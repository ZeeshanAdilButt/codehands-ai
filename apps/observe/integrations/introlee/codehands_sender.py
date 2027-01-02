"""Synthetic-ready CodeHands Observe sender for Introlee's observability writer.

Maps Introlee's `open_step(row)`, `close_step(id, fields)`, and `call(row)` events
into CodeHands `/v1/traces` spans with local PII/secret redaction, bounded
non-blocking background batching, timeouts, and idempotent retries.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
import json
import logging
import os
import queue
import re
import threading
import time
from typing import Any, Callable
import urllib.error
import urllib.parse
import urllib.request

logger = logging.getLogger("codehands.observe.introlee")

_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_AUTH_HEADER_RE = re.compile(r"\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})", re.IGNORECASE)
_CHO_KEY_RE = re.compile(r"\bcho_[A-Za-z0-9]{8,}\.[A-Za-z0-9]{16,}\b")
_API_KEY_RE = re.compile(
    r"\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b"
)
_JWT_RE = re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b")
_KV_SECRET_RE = re.compile(
    r"""\b(api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|private[_-]?key|secret|password|passwd|pwd|authorization)\b(\s*[:=]\s*)(?:"([^"\r\n]{4,})"|'([^'\r\n]{4,})'|([^\s,;'"&}\r\n]{4,}))""",
    re.IGNORECASE,
)
_PHONE_RE = re.compile(
    r"(?<!\w)(?:\+\d{1,3}[-.\s()]*)?(?:\(?\d{3}\)?[-.\s]+\d{3}[-.\s]+\d{4}|\+\d{1,3}[-.\s]?\d{2,4}[-.\s]?\d{3,4}[-.\s]?\d{3,4}|03\d{2}[-.\s]?\d{7})(?!\w)"
)

_SENSITIVE_KEY_RE = re.compile(
    r"^(?:.*[_-])?(?:password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|auth(?:orization)?|cookie|private_?key|client_?secret|ssn|credit_?card|card_?number|cvv)$",
    re.IGNORECASE,
)
_PII_NAME_KEY_RE = re.compile(
    r"^(?:user_?name|full_?name|customer_?name|first_?name|last_?name|contact_?name|person_?name|caller_?name|sender_?name|recipient_?name|employee_?name|author_?name|user_?email|email)$",
    re.IGNORECASE,
)
_HUMAN_NAME_VALUE_RE = re.compile(r"^[A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){1,2}$")
_INTRO_NAME_RE = re.compile(
    r"\b([Hh]i|[Hh]ello|[Hh]ey)(,?\s+(?:[Ii]\s+am|[Ii]'m|[Tt]his\s+is)\s+)([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2})\b"
)
_SELF_NAME_RE = re.compile(
    r"\b([Mm]y\s+name\s+is|[Ii]\s+am|[Ii]'m|[Cc]all\s+me)(\s+)([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2})\b"
)
_LABELED_NAME_RE = re.compile(
    r"""\b((?:full|user|customer|contact|sender|recipient|person)[_ ]?name\s*[:=]\s*)(?:"([^"\r\n]{2,60})"|'([^'\r\n]{2,60})'|([A-Z][a-z]{1,24}(?:\s+[A-Z][a-z]{1,24}){0,2}))""",
    re.IGNORECASE,
)
_TOKEN_COUNT_KEY_RE = re.compile(
    r"^(?:max_?tokens?|input_?tokens|output_?tokens|tokens?_?(?:in|out|count|used|limit|usage))$",
    re.IGNORECASE,
)


def redact_text(text: str) -> str:
    if not text:
        return text
    text = _AUTH_HEADER_RE.sub(lambda m: f"{m.group(1)} [REDACTED_TOKEN]", text)
    text = _CHO_KEY_RE.sub("[REDACTED_KEY]", text)
    text = _API_KEY_RE.sub("[REDACTED_KEY]", text)
    text = _JWT_RE.sub("[REDACTED_JWT]", text)

    def _replace_kv(m: re.Match[str]) -> str:
        val = m.group(3) or m.group(4) or m.group(5) or ""
        if not val or val.startswith("[REDACTED_") or val.lower() in {"true", "false", "null", "none"}:
            return m.group(0)
        quote = '"' if m.group(3) is not None else "'" if m.group(4) is not None else ""
        return f"{m.group(1)}{m.group(2)}{quote}[REDACTED_SECRET]{quote}"

    text = _KV_SECRET_RE.sub(_replace_kv, text)
    text = _EMAIL_RE.sub("[REDACTED_EMAIL]", text)
    text = _PHONE_RE.sub("[REDACTED_PHONE]", text)
    text = _INTRO_NAME_RE.sub(r"\1\2[REDACTED_NAME]", text)
    text = _SELF_NAME_RE.sub(r"\1\2[REDACTED_NAME]", text)

    def _replace_labeled_name(m: re.Match[str]) -> str:
        val = m.group(2) or m.group(3) or m.group(4) or ""
        if not val or val.startswith("[REDACTED_"):
            return m.group(0)
        quote = '"' if m.group(2) is not None else "'" if m.group(3) is not None else ""
        return f"{m.group(1)}{quote}[REDACTED_NAME]{quote}"

    text = _LABELED_NAME_RE.sub(_replace_labeled_name, text)
    return text


def redact_value(value: Any, key_hint: str | None = None, _seen: set[int] | None = None) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        if value.startswith("[REDACTED_"):
            return value
        if key_hint:
            if _SENSITIVE_KEY_RE.match(key_hint) and not _TOKEN_COUNT_KEY_RE.match(key_hint):
                return "[REDACTED_SECRET]" if value else value
            if _PII_NAME_KEY_RE.match(key_hint):
                return "[REDACTED_EMAIL]" if "@" in value else "[REDACTED_NAME]" if value else value
            if key_hint.lower() == "name" and _HUMAN_NAME_VALUE_RE.match(value.strip()):
                return "[REDACTED_NAME]"
        return redact_text(value)
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, (int, float, bool)):
        return value
    if _seen is None:
        _seen = set()
    obj_id = id(value)
    if obj_id in _seen:
        return "[Circular]"
    if isinstance(value, dict):
        _seen.add(obj_id)
        return {str(k): redact_value(v, str(k), _seen) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        _seen.add(obj_id)
        return [redact_value(item, None, _seen) for item in value]
    return redact_text(str(value))


def _to_epoch_ms(value: Any) -> int | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        # Heuristic: seconds vs milliseconds
        return int(value * 1000) if 0 < value < 1e11 else int(value)
    if isinstance(value, datetime):
        dt = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        if s.endswith("Z"):
            s = s[:-1] + "+00:00"
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    return None


def _to_int(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        n = int(value)
        return n if n >= 0 else None
    except (TypeError, ValueError):
        return None


def _to_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        n = float(value)
        return n if n >= 0 else None
    except (TypeError, ValueError):
        return None


def _map_kind(raw_kind: Any) -> tuple[str, str | None]:
    kind = str(raw_kind or "step").strip().lower()
    if kind in {"job", "agent"}:
        return "agent", None
    if kind in {"tool", "data_call"}:
        return "tool", None
    if kind in {"model", "retrieval", "step"}:
        return kind, None
    return "step", kind


def _map_status(raw_status: Any, ended_at: int | None, error: str | None) -> str:
    s = str(raw_status or "").strip().lower()
    if s in {"done", "ok", "succeeded", "success"}:
        return "ok"
    if s in {"failed", "error"}:
        return "error"
    if s in {"cancelled", "canceled"}:
        return "cancelled"
    if s == "skipped":
        return "skipped"
    if s in {"running", "started", "open"}:
        return "running"
    if ended_at is None:
        return "running"
    return "error" if error else "ok"


@dataclass(frozen=True)
class CodeHandsConfig:
    endpoint: str = ""
    api_key: str = ""
    enabled: bool = False
    batch_size: int = 50
    flush_interval_s: float = 1.0
    max_queue_size: int = 1000
    max_open_steps: int = 2000
    timeout_s: float = 5.0
    max_retries: int = 2
    retry_backoff_s: float = 0.25

    @classmethod
    def from_env(cls) -> "CodeHandsConfig":
        return cls(
            endpoint=os.environ.get("CODEHANDS_OBSERVE_URL", "").strip(),
            api_key=os.environ.get("CODEHANDS_OBSERVE_KEY", "").strip(),
            enabled=os.environ.get("CODEHANDS_OBSERVE_ENABLED", "").strip().lower() in {"1", "true", "yes"},
        )


def _extract_metadata(row: dict[str, Any]) -> dict[str, Any]:
    """Read Introlee's `meta` (preferred) and legacy `metadata` with clear precedence."""
    out: dict[str, Any] = {}
    for key in ("metadata", "meta"):
        raw = row.get(key)
        if raw is None:
            continue
        if isinstance(raw, dict):
            out.update(raw)
        else:
            out[key] = raw
    return out


class CodeHandsSender:
    """Non-blocking, bounded, PII-redacting sender for Introlee observability events."""

    def __init__(
        self,
        config: CodeHandsConfig,
        *,
        transport: Callable[[str, dict[str, Any], dict[str, str], float], tuple[int, str]] | None = None,
    ) -> None:
        self._config = config
        self._transport = transport or self._default_http_post
        self._queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=max(1, config.max_queue_size))
        self._open_steps: dict[str, dict[str, Any]] = {}
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._flush_event = threading.Event()
        self._worker: threading.Thread | None = None
        if self._is_active():
            self._worker = threading.Thread(target=self._worker_loop, name="codehands-observe-sender", daemon=True)
            self._worker.start()

    def _is_active(self) -> bool:
        return bool(self._config.enabled and self._config.endpoint and self._config.api_key)

    def open_step(self, row: dict[str, Any]) -> None:
        if not self._is_active():
            return
        try:
            step_id = str(row["id"])
            copied = dict(row)
            with self._lock:
                if len(self._open_steps) >= self._config.max_open_steps:
                    oldest_key = next(iter(self._open_steps))
                    self._open_steps.pop(oldest_key, None)
                self._open_steps[step_id] = copied
            span = self._map_step(copied, is_open=True)
            self._enqueue(span)
        except Exception as exc:
            logger.warning("codehands observe open_step failed: %s", redact_text(str(exc)))

    def close_step(self, step_id: str, fields: dict[str, Any] | None = None) -> None:
        if not self._is_active():
            return
        try:
            with self._lock:
                base = self._open_steps.pop(str(step_id), {"id": str(step_id)})
            merged = {**base, **(fields or {}), "id": str(step_id)}
            span = self._map_step(merged, is_open=False)
            self._enqueue(span)
        except Exception as exc:
            logger.warning("codehands observe close_step failed: %s", redact_text(str(exc)))

    def call(self, row: dict[str, Any]) -> None:
        if not self._is_active():
            return
        try:
            span = self._map_call(row)
            self._enqueue(span)
        except Exception as exc:
            logger.warning("codehands observe call failed: %s", redact_text(str(exc)))

    def _map_step(self, row: dict[str, Any], *, is_open: bool) -> dict[str, Any]:
        step_id = str(row["id"])
        trace_id = str(row.get("job_id") or step_id)
        kind, original_kind = _map_kind(row.get("kind"))
        started_at = _to_epoch_ms(row.get("started_at") or row.get("created_at")) or int(time.time() * 1000)
        ended_at = None if is_open and row.get("ended_at") is None else _to_epoch_ms(row.get("ended_at"))
        if not is_open and ended_at is None:
            ended_at = int(time.time() * 1000)
        error = row.get("error")
        error_text = redact_text(str(error)) if error is not None else None
        status = _map_status(row.get("status"), ended_at, error_text)

        metadata = _extract_metadata(row)
        if original_kind:
            metadata["introlee_kind"] = original_kind

        user_id = row.get("user_id")
        safe_user_id = redact_text(str(user_id)) if user_id is not None else None

        span: dict[str, Any] = {
            "id": step_id,
            "traceId": trace_id,
            "parentId": str(row["parent_id"]) if row.get("parent_id") is not None else None,
            "name": redact_text(str(row.get("name") or original_kind or kind)),
            "kind": kind,
            "status": status,
            "startedAt": started_at,
            "endedAt": ended_at,
            "provider": str(row["provider"]) if row.get("provider") is not None else None,
            "model": str(row["model"]) if row.get("model") is not None else None,
            "tokensIn": _to_int(row.get("input_tokens")),
            "tokensOut": _to_int(row.get("output_tokens")),
            "costUsd": _to_float(row.get("cost_usd")),
            "error": error_text,
            "input": redact_value(row.get("input")),
            "output": redact_value(row.get("output")),
            "metadata": redact_value(metadata) if metadata else None,
            "userId": safe_user_id,
            "sessionId": str(row["thread_id"]) if row.get("thread_id") is not None else None,
        }
        return {k: v for k, v in span.items() if v is not None}

    def _map_call(self, row: dict[str, Any]) -> dict[str, Any]:
        call_id = str(row["id"])
        trace_id = str(row.get("job_id") or call_id)
        started_at = _to_epoch_ms(row.get("created_at") or row.get("started_at")) or int(time.time() * 1000)
        latency_ms = _to_int(row.get("latency_ms"))
        ended_at = _to_epoch_ms(row.get("ended_at"))
        if ended_at is None and latency_ms is not None:
            ended_at = started_at + latency_ms

        raw_status = str(row.get("status") or "ok").strip().lower()
        error_parts = []
        if raw_status != "ok":
            error_parts.append(raw_status)
        if row.get("error_class"):
            error_parts.append(str(row["error_class"]))
        if row.get("error"):
            error_parts.append(str(row["error"]))
        error_text = redact_text(": ".join(error_parts)) if error_parts else None
        status = "ok" if raw_status == "ok" else "error"

        user_id = row.get("user_id")
        safe_user_id = redact_text(str(user_id)) if user_id is not None else None

        metadata = _extract_metadata(row)
        if raw_status != "ok":
            metadata["introlee_call_status"] = raw_status

        span: dict[str, Any] = {
            "id": call_id,
            "traceId": trace_id,
            "parentId": str(row["step_id"]) if row.get("step_id") is not None else None,
            "name": str(row.get("model") or "blocked model call"),
            "kind": "model",
            "status": status,
            "startedAt": started_at,
            "endedAt": ended_at if ended_at is not None else started_at,
            "provider": str(row["provider"]) if row.get("provider") is not None else None,
            "model": str(row["model"]) if row.get("model") is not None else None,
            "tokensIn": _to_int(row.get("input_tokens")),
            "tokensOut": _to_int(row.get("output_tokens")),
            "costUsd": _to_float(row.get("cost_usd")),
            "error": error_text,
            "input": redact_value(row.get("input")),
            "output": redact_value(row.get("output")),
            "metadata": redact_value(metadata) if metadata else None,
            "userId": safe_user_id,
            "sessionId": str(row["thread_id"]) if row.get("thread_id") is not None else None,
        }
        return {k: v for k, v in span.items() if v is not None}

    def _enqueue(self, span: dict[str, Any]) -> None:
        try:
            self._queue.put_nowait(span)
        except queue.Full:
            # Bounded queue: drop oldest queued item so Introlee never blocks or OOMs.
            try:
                self._queue.get_nowait()
                self._queue.put_nowait(span)
            except queue.Empty:
                pass
            logger.warning("codehands observe queue full; dropped oldest span")

    def flush(self, timeout_s: float = 5.0) -> None:
        if not self._is_active():
            return
        self._flush_event.set()
        deadline = time.monotonic() + timeout_s
        while not self._queue.empty() and time.monotonic() < deadline:
            time.sleep(0.02)

    def close(self, timeout_s: float = 5.0) -> None:
        if not self._worker:
            return
        self.flush(timeout_s=timeout_s)
        self._stop_event.set()
        self._flush_event.set()
        self._worker.join(timeout=timeout_s)

    def _worker_loop(self) -> None:
        max_batch = min(500, max(1, self._config.batch_size))
        while not self._stop_event.is_set() or not self._queue.empty():
            batch: list[dict[str, Any]] = []
            try:
                first = self._queue.get(timeout=self._config.flush_interval_s)
                batch.append(first)
                while len(batch) < max_batch:
                    batch.append(self._queue.get_nowait())
            except queue.Empty:
                pass
            if batch:
                self._send_batch(self._dedupe_batch(batch))
            self._flush_event.clear()

    @staticmethod
    def _dedupe_batch(batch: list[dict[str, Any]]) -> list[dict[str, Any]]:
        merged: dict[tuple[str, str], dict[str, Any]] = {}
        for span in batch:
            key = (str(span["traceId"]), str(span["id"]))
            prev = merged.get(key)
            if prev is None:
                merged[key] = span
            else:
                # Preserve earlier input/name/startedAt if the later update omitted them.
                combined = {**prev, **span}
                if "input" in prev and "input" not in span:
                    combined["input"] = prev["input"]
                merged[key] = combined
        return list(merged.values())

    def _send_batch(self, spans: list[dict[str, Any]]) -> None:
        url = f"{self._config.endpoint.rstrip('/')}/v1/traces"
        headers = {
            "Authorization": f"Bearer {self._config.api_key}",
            "Content-Type": "application/json",
        }
        payload = {"spans": spans}
        attempts = max(1, self._config.max_retries + 1)
        for attempt in range(attempts):
            try:
                status, body = self._transport(url, payload, headers, self._config.timeout_s)
                if 200 <= status < 300:
                    return
                if status in {400, 401, 403, 404, 413}:
                    logger.warning("codehands observe rejected batch (%s): %s", status, redact_text(body[:300]))
                    return
                logger.warning("codehands observe transient status %s on attempt %s", status, attempt + 1)
            except Exception as exc:
                logger.warning("codehands observe send error on attempt %s: %s", attempt + 1, redact_text(str(exc)))
            if attempt + 1 < attempts:
                time.sleep(self._config.retry_backoff_s * (2**attempt))

    @staticmethod
    def _default_http_post(url: str, payload: dict[str, Any], headers: dict[str, str], timeout_s: float) -> tuple[int, str]:
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                return resp.status, resp.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as err:
            return err.code, err.read().decode("utf-8", errors="replace")
