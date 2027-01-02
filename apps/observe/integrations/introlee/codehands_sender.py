"""Synthetic-ready CodeHands Observe sender for Introlee's observability writer.

Maps Introlee's `open_step(row)`, `close_step(id, fields)`, and `call(row)` events
into CodeHands `/v1/traces` spans with Introlee's identity-aware PII redaction
(`private.py` + `langsmith_write.py`), secret redaction, bounded non-blocking
background batching, timeouts, and idempotent retries.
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

# Introlee private.py markers & constants
NAME, EMAIL, PHONE = "[name]", "[email]", "[phone]"
NOT_KNOWN = "[left out: the person's name was not known]"
MIN_NAME = 3
_LABELS = {"role", "type"}

_EMAIL_RE = re.compile(r"(?<![\w.+-])[\w.+-]+@[\w-]+(?:\.[\w-]+)+")
_PHONE_RE = re.compile(
    r"(?<![\w+])\+\d[\d ().-]{7,}\d"
    r"|(?<![\w+.,/$#-])(?:"
    r"\(\d{3}\)[ .-]?\d{3}[ .-]\d{4}"
    r"|\d{3}([.-])\d{3}\1\d{4}"
    r"|0(?=[1-9])(?:[ -]?\d){9,10}"
    r")(?![\w-]|[.,]\d)"
)
_CODE_RE = re.compile(r"[\w.]+(: [\w.]+)?")

# Secret & token patterns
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
_SENSITIVE_KEY_RE = re.compile(
    r"^(?:.*[_-])?(?:password|passwd|pwd|secret|api_?key|access_?token|refresh_?token|auth(?:orization)?|cookie|private_?key|client_?secret|ssn|credit_?card|card_?number|cvv)$",
    re.IGNORECASE,
)
_TOKEN_COUNT_KEY_RE = re.compile(
    r"^(?:max_?tokens?|input_?tokens|output_?tokens|cached_?tokens|reasoning_?tokens|token_?usage|tokens?_?(?:in|out|count|used|limit|usage))$",
    re.IGNORECASE,
)


def person_pattern(name: str | None, email: str | None) -> re.Pattern[str] | None:
    """Build regex matching the person's email, full name, and name parts (>= MIN_NAME)."""
    options = [rf"(?i:{re.escape(email)})"] if email else []
    names = name.split() if name else []
    if len(names) > 1:
        options.append(rf"(?i:{r'\s+'.join(map(re.escape, names))})")
    for part in sorted({n for n in names if len(n) >= MIN_NAME}, key=len, reverse=True):
        forms = {part, part.title(), part.upper()}
        options += [re.escape(form) for form in sorted(forms)]
    return re.compile(rf"(?<!\w)(?:{'|'.join(options)})(?!\w)") if options else None


def without_person(value: Any, name: str | None, email: str | None) -> Any:
    """Redact known person's name and email across nested structures."""
    pattern = person_pattern(name, email)
    return _replace_person(value, pattern) if pattern else value


def _replace_person(value: Any, pattern: re.Pattern[str], _seen: set[int] | None = None) -> Any:
    if isinstance(value, str):
        return pattern.sub(lambda m: EMAIL if "@" in m.group() else NAME, value)
    if isinstance(value, Decimal):
        return float(value)
    if value is None or isinstance(value, (int, float, bool)):
        return value
    if _seen is None:
        _seen = set()
    obj_id = id(value)
    if obj_id in _seen:
        return "[Circular]"
    if isinstance(value, dict):
        _seen.add(obj_id)
        return {
            k: v if k in _LABELS else _replace_person(v, pattern, _seen)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        _seen.add(obj_id)
        return [_replace_person(v, pattern, _seen) for v in value]
    return value


def without_contacts(value: Any, _seen: set[int] | None = None) -> Any:
    """Redact every email and phone number across nested strings, dicts, and lists."""
    if isinstance(value, str):
        return _PHONE_RE.sub(PHONE, _EMAIL_RE.sub(EMAIL, value))
    if isinstance(value, Decimal):
        return float(value)
    if value is None or isinstance(value, (int, float, bool)):
        return value
    if _seen is None:
        _seen = set()
    obj_id = id(value)
    if obj_id in _seen:
        return "[Circular]"
    if isinstance(value, dict):
        _seen.add(obj_id)
        return {
            without_contacts(k, _seen): without_contacts(v, _seen)
            for k, v in value.items()
        }
    if isinstance(value, (list, tuple)):
        _seen.add(obj_id)
        return [without_contacts(v, _seen) for v in value]
    return value


def redact_secrets_text(text: str) -> str:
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

    return _KV_SECRET_RE.sub(_replace_kv, text)


def redact_secrets_value(value: Any, key_hint: str | None = None, _seen: set[int] | None = None) -> Any:
    if value is None:
        return None
    if isinstance(value, str):
        if value.startswith("[REDACTED_") or value in {NAME, EMAIL, PHONE, NOT_KNOWN}:
            return value
        if key_hint and _SENSITIVE_KEY_RE.match(key_hint) and not _TOKEN_COUNT_KEY_RE.match(key_hint):
            return "[REDACTED_SECRET]" if value else value
        return redact_secrets_text(value)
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
        return {str(k): redact_secrets_value(v, str(k), _seen) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        _seen.add(obj_id)
        return [redact_secrets_value(item, None, _seen) for item in value]
    return redact_secrets_text(str(value))


def redact_text(text: str, *, name: str | None = None, email: str | None = None) -> str:
    return redact_secrets_text(without_contacts(without_person(text, name, email)))


def redact_value(value: Any, *, name: str | None = None, email: str | None = None) -> Any:
    return redact_secrets_value(without_contacts(without_person(value, name, email)))


def _to_epoch_ms(value: Any) -> int | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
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
    """Non-blocking, bounded, identity-aware PII-redacting sender for Introlee events."""

    def __init__(
        self,
        config: CodeHandsConfig,
        *,
        transport: Callable[[str, dict[str, Any], dict[str, str], float], tuple[int, str]] | None = None,
        identity_resolver: Callable[[Any], tuple[str | None, str | None]] | None = None,
    ) -> None:
        self._config = config
        self._transport = transport or self._default_http_post
        self._identity_resolver = identity_resolver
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

    def _names(self, row: dict[str, Any]) -> tuple[str | None, str | None]:
        user_id = row.get("user_id")
        resolved_name: str | None = None
        resolved_email: str | None = None
        if user_id is not None and self._identity_resolver is not None:
            resolved_name, resolved_email = self._identity_resolver(user_id)
        if resolved_email is None and isinstance(user_id, str) and _EMAIL_RE.fullmatch(user_id.strip()):
            resolved_email = user_id.strip()
        name = row.get("user_name") or resolved_name
        email = row.get("user_email") or resolved_email
        return (str(name) if name else None, str(email) if email else None)

    def _may_send(self, row: dict[str, Any]) -> bool:
        user_id = row.get("user_id")
        name, email = self._names(row)
        if user_id is None:
            return row.get("job_kind") == "planner_eval" or bool(name or email)
        return bool(name or email)

    def _withheld(self, row: dict[str, Any]) -> dict[str, Any]:
        if self._may_send(row):
            return row
        out = dict(row)
        for side in ("input", "output"):
            if out.get(side) is not None:
                out[side] = {"left_out": NOT_KNOWN}
        if out.get("goal_title"):
            out["goal_title"] = NOT_KNOWN
        out["meta"] = None
        out["metadata"] = None
        if out.get("error") and not _CODE_RE.fullmatch(str(out["error"])):
            out["error"] = NOT_KNOWN
        return out

    def _withheld_call(self, row: dict[str, Any]) -> dict[str, Any]:
        if self._may_send(row):
            return row
        out = dict(row)
        if out.get("input") is not None:
            out["input"] = {"left_out": NOT_KNOWN}
        if out.get("output") is not None:
            out["output"] = {"left_out": NOT_KNOWN}
        out["tools"] = None
        out["meta"] = None
        out["metadata"] = None
        if out.get("error") and not _CODE_RE.fullmatch(str(out["error"])):
            out["error"] = NOT_KNOWN
        return out

    def _clean(self, row: dict[str, Any], value: Any) -> Any:
        name, email = self._names(row)
        return redact_value(value, name=name, email=email)

    def _clean_text(self, row: dict[str, Any], text: str) -> str:
        name, email = self._names(row)
        return redact_text(text, name=name, email=email)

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
            logger.warning("codehands observe open_step failed: %s", redact_secrets_text(str(exc)))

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
            logger.warning("codehands observe close_step failed: %s", redact_secrets_text(str(exc)))

    def call(self, row: dict[str, Any]) -> None:
        if not self._is_active():
            return
        try:
            span = self._map_call(row)
            self._enqueue(span)
        except Exception as exc:
            logger.warning("codehands observe call failed: %s", redact_secrets_text(str(exc)))

    def _map_step(self, row: dict[str, Any], *, is_open: bool) -> dict[str, Any]:
        shown = self._withheld(row)
        step_id = str(shown["id"])
        trace_id = str(shown.get("job_id") or step_id)
        kind, original_kind = _map_kind(shown.get("kind"))
        started_at = _to_epoch_ms(shown.get("started_at") or shown.get("created_at")) or int(time.time() * 1000)
        ended_at = None if is_open and shown.get("ended_at") is None else _to_epoch_ms(shown.get("ended_at"))
        if not is_open and ended_at is None:
            ended_at = int(time.time() * 1000)

        error = shown.get("error")
        error_text = self._clean_text(row, str(error)) if error is not None else None
        status = _map_status(shown.get("status"), ended_at, error_text)

        metadata = _extract_metadata(shown)
        if original_kind:
            metadata["introlee_kind"] = original_kind

        user_id = shown.get("user_id")
        safe_user_id = self._clean_text(row, str(user_id)) if user_id is not None else None

        span: dict[str, Any] = {
            "id": step_id,
            "traceId": trace_id,
            "parentId": str(shown["parent_id"]) if shown.get("parent_id") is not None else None,
            "name": self._clean_text(row, str(shown.get("name") or original_kind or kind)),
            "kind": kind,
            "status": status,
            "startedAt": started_at,
            "endedAt": ended_at,
            "provider": str(shown["provider"]) if shown.get("provider") is not None else None,
            "model": str(shown["model"]) if shown.get("model") is not None else None,
            "tokensIn": _to_int(shown.get("input_tokens")),
            "tokensOut": _to_int(shown.get("output_tokens")),
            "costUsd": _to_float(shown.get("cost_usd")),
            "error": error_text,
            "input": self._clean(row, shown.get("input")),
            "output": self._clean(row, shown.get("output")),
            "metadata": self._clean(row, metadata) if metadata else None,
            "userId": safe_user_id,
            "sessionId": str(shown["thread_id"]) if shown.get("thread_id") is not None else None,
        }
        return {k: v for k, v in span.items() if v is not None}

    def _map_call(self, row: dict[str, Any]) -> dict[str, Any]:
        shown = self._withheld_call(row)
        call_id = str(shown["id"])
        trace_id = str(shown.get("job_id") or call_id)
        started_at = _to_epoch_ms(shown.get("created_at") or shown.get("started_at")) or int(time.time() * 1000)
        latency_ms = _to_int(shown.get("latency_ms"))
        ended_at = _to_epoch_ms(shown.get("ended_at"))
        if ended_at is None and latency_ms is not None:
            ended_at = started_at + latency_ms

        raw_status = str(shown.get("status") or "ok").strip().lower()
        error_parts = []
        if raw_status != "ok":
            error_parts.append(raw_status)
        if shown.get("error_class"):
            error_parts.append(str(shown["error_class"]))
        if shown.get("error"):
            error_parts.append(str(shown["error"]))
        error_text = self._clean_text(row, ": ".join(error_parts)) if error_parts else None
        status = "ok" if raw_status == "ok" else "error"

        user_id = shown.get("user_id")
        safe_user_id = self._clean_text(row, str(user_id)) if user_id is not None else None

        metadata = _extract_metadata(shown)
        if raw_status != "ok":
            metadata["introlee_call_status"] = raw_status

        span: dict[str, Any] = {
            "id": call_id,
            "traceId": trace_id,
            "parentId": str(shown["step_id"]) if shown.get("step_id") is not None else None,
            "name": str(shown.get("model") or "blocked model call"),
            "kind": "model",
            "status": status,
            "startedAt": started_at,
            "endedAt": ended_at if ended_at is not None else started_at,
            "provider": str(shown["provider"]) if shown.get("provider") is not None else None,
            "model": str(shown["model"]) if shown.get("model") is not None else None,
            "tokensIn": _to_int(shown.get("input_tokens")),
            "tokensOut": _to_int(shown.get("output_tokens")),
            "costUsd": _to_float(shown.get("cost_usd")),
            "error": error_text,
            "input": self._clean(row, shown.get("input")),
            "output": self._clean(row, shown.get("output")),
            "metadata": self._clean(row, metadata) if metadata else None,
            "userId": safe_user_id,
            "sessionId": str(shown["thread_id"]) if shown.get("thread_id") is not None else None,
        }
        return {k: v for k, v in span.items() if v is not None}

    def _enqueue(self, span: dict[str, Any]) -> None:
        try:
            self._queue.put_nowait(span)
        except queue.Full:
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
                    logger.warning("codehands observe rejected batch (%s): %s", status, redact_secrets_text(body[:300]))
                    return
                logger.warning("codehands observe transient status %s on attempt %s", status, attempt + 1)
            except Exception as exc:
                logger.warning("codehands observe send error on attempt %s: %s", attempt + 1, redact_secrets_text(str(exc)))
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
