from decimal import Decimal
import http.server
import json
import sys
import threading
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from codehands_sender import CodeHandsConfig, CodeHandsSender, NOT_KNOWN  # noqa: E402


class IntroleeAdapterTests(unittest.TestCase):
    def test_disabled_by_default_is_noop(self) -> None:
        calls: list[dict] = []

        def fake_transport(url, payload, headers, timeout_s):
            calls.append(payload)
            return 200, '{"received": 1}'

        sender = CodeHandsSender(CodeHandsConfig(), transport=fake_transport)
        sender.open_step({"id": "s1", "job_id": "j1", "kind": "job", "name": "Run"})
        sender.close_step("s1", {"status": "done"})
        sender.call({"id": "c1", "status": "ok"})
        sender.close()
        self.assertEqual(calls, [])

    def test_maps_steps_approvals_and_model_calls_with_redaction(self) -> None:
        sent_batches: list[list[dict]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                sent_batches.append(body["spans"])
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(json.dumps({"received": len(body["spans"])}).encode("utf-8"))

            def log_message(self, format, *args):
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            endpoint = f"http://127.0.0.1:{server.server_address[1]}"
            sender = CodeHandsSender(
                CodeHandsConfig(
                    endpoint=endpoint,
                    api_key="cho_1234567890ab." + "c" * 64,
                    enabled=True,
                    batch_size=20,
                    flush_interval_s=0.05,
                )
            )
            sender.open_step(
                {
                    "id": "step-job",
                    "job_id": "job-1",
                    "kind": "job",
                    "name": "Handle order for alice@example.com",
                    "started_at": "2027-01-02T12:00:00Z",
                    "user_id": "user-1",
                    "user_name": "Alice",
                    "user_email": "alice@example.com",
                    "thread_id": "thread-1",
                    "input": {
                        "user_email": "alice@example.com",
                        "user_name": "Alice",
                        "phone": "415-555-0123",
                        "api_key": "sk-proj-secret1234567890abcdef",
                        "input_tokens": 120,
                    },
                }
            )
            sender.open_step(
                {
                    "id": "step-approval",
                    "job_id": "job-1",
                    "parent_id": "step-job",
                    "kind": "approval",
                    "name": "Manager approval",
                    "started_at": "2027-01-02T12:00:01Z",
                }
            )
            sender.close_step(
                "step-approval",
                {
                    "status": "done",
                    "ended_at": "2027-01-02T12:00:02Z",
                    "output": {"approved": True},
                },
            )
            sender.call(
                {
                    "id": "call-1",
                    "job_id": "job-1",
                    "step_id": "step-job",
                    "model": "gpt-5",
                    "provider": "openai",
                    "status": "ok",
                    "created_at": "2027-01-02T12:00:03Z",
                    "latency_ms": 250,
                    "input_tokens": 100,
                    "output_tokens": 50,
                    "cost_usd": Decimal("0.0125"),
                }
            )
            sender.call(
                {
                    "id": "call-blocked",
                    "status": "rate_limited",
                    "error_class": "RateLimitError",
                    "created_at": "2027-01-02T12:00:04Z",
                }
            )
            sender.close_step(
                "step-job",
                {
                    "status": "done",
                    "ended_at": "2027-01-02T12:00:05Z",
                    "output": "Contact +1 415-555-0199",
                },
            )
            sender.close(timeout_s=5.0)
        finally:
            server.shutdown()
            server.server_close()

        spans = [s for batch in sent_batches for s in batch]
        by_id = {s["id"]: s for s in spans}

        job = by_id["step-job"]
        self.assertEqual(job["traceId"], "job-1")
        self.assertEqual(job["kind"], "agent")
        self.assertEqual(job["status"], "ok")
        self.assertEqual(job["name"], "Handle order for [email]")
        self.assertEqual(job["input"]["user_email"], "[email]")
        self.assertEqual(job["input"]["user_name"], "[name]")
        self.assertEqual(job["input"]["phone"], "[phone]")
        self.assertEqual(job["input"]["api_key"], "[REDACTED_SECRET]")
        self.assertEqual(job["input"]["input_tokens"], 120)
        self.assertEqual(job["output"], "Contact [phone]")
        self.assertEqual(job["userId"], "user-1")
        self.assertEqual(job["sessionId"], "thread-1")

        approval = by_id["step-approval"]
        self.assertEqual(approval["kind"], "step")
        self.assertEqual(approval["parentId"], "step-job")
        self.assertEqual(approval["metadata"]["introlee_kind"], "approval")

        model_call = by_id["call-1"]
        self.assertEqual(model_call["kind"], "model")
        self.assertEqual(model_call["name"], "gpt-5")
        self.assertEqual(model_call["parentId"], "step-job")
        self.assertEqual(model_call["endedAt"] - model_call["startedAt"], 250)
        self.assertAlmostEqual(model_call["costUsd"], 0.0125)

        blocked = by_id["call-blocked"]
        self.assertEqual(blocked["traceId"], "call-blocked")
        self.assertEqual(blocked["name"], "blocked model call")
        self.assertEqual(blocked["status"], "error")
        self.assertIn("rate_limited", blocked["error"])
        self.assertIn("RateLimitError", blocked["error"])

    def test_retries_transient_error_without_duplicating_and_never_raises(self) -> None:
        attempts = 0
        delivered: list[dict] = []

        def flaky_transport(url, payload, headers, timeout_s):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                return 503, "unavailable"
            delivered.append(payload)
            return 200, '{"received": 1}'

        sender = CodeHandsSender(
            CodeHandsConfig(
                endpoint="http://127.0.0.1:9999",
                api_key="cho_1234567890ab." + "d" * 64,
                enabled=True,
                flush_interval_s=0.02,
                max_retries=2,
                retry_backoff_s=0.01,
            ),
            transport=flaky_transport,
        )
        sender.open_step({"id": "s1", "job_id": "j1", "kind": "tool", "name": "lookup"})
        sender.close(timeout_s=5.0)
        self.assertEqual(attempts, 2)
        self.assertEqual(len(delivered), 1)
        self.assertEqual(len(delivered[0]["spans"]), 1)

    def test_identity_aware_name_and_contact_redaction_and_unknown_identity_withholding(self) -> None:
        delivered: list[dict] = []

        def capture_transport(url, payload, headers, timeout_s):
            delivered.extend(payload["spans"])
            return 200, '{"received": 1}'

        sender = CodeHandsSender(
            CodeHandsConfig(
                endpoint="http://127.0.0.1:9999",
                api_key="cho_1234567890ab." + "a" * 64,
                enabled=True,
                flush_interval_s=0.02,
            ),
            transport=capture_transport,
        )
        # 1. Known user: full name + individual name part + email + phone + nested meta + secrets
        sender.open_step(
            {
                "id": "tool-known",
                "job_id": "job-names",
                "kind": "tool",
                "name": "lookup_order",
                "started_at": "2027-01-02T12:00:00Z",
                "user_id": "user-sara",
                "user_name": "Sara Khan",
                "user_email": "sara.khan@example.com",
                "input": {
                    "prompt": "Sara Khan wants a job",
                    "follow_up": "Sara applied for this role",
                    "contact": "Reach her at sara.khan@example.com or 415-555-0123",
                    "api_key": "sk-proj-secret1234567890abcdef",
                    "tool_name": "lookup_order",
                    "technical_note": "PostgreSQL 16 HTTP 503 retryable",
                },
                "meta": {
                    "source": "introlee",
                    "nested": {"applicant": "Sara Khan", "email": "sara.khan@example.com"},
                    "shared": "from_meta",
                },
                "metadata": {"shared": "from_metadata", "extra": "kept"},
            }
        )
        sender.close_step(
            "tool-known",
            {
                "status": "done",
                "ended_at": "2027-01-02T12:00:01Z",
                "output": "Sara applied for this role. Order 4500012345 processed with max_tokens=4000.",
            },
        )
        # 2. Unknown identity step: input/output/meta/sentence-error withheld, timings & status kept
        sender.open_step(
            {
                "id": "step-unknown",
                "job_id": "job-unknown",
                "kind": "step",
                "name": "chat_turn",
                "started_at": "2027-01-02T12:00:02Z",
                "user_id": "user-unknown",
                "input": {"prompt": "Someone's unredacted secret text"},
                "meta": {"note": "Should be withheld"},
                "metadata": {"legacy": "Also withheld"},
                "error": "Failed for Sara Khan",
            }
        )
        sender.close_step(
            "step-unknown",
            {
                "status": "failed",
                "ended_at": "2027-01-02T12:00:03Z",
                "output": {"answer": "Unredacted answer"},
            },
        )
        # 3. Unknown identity model call: input/output withheld, tokens/cost/model/provider preserved
        sender.call(
            {
                "id": "call-unknown",
                "job_id": "job-unknown",
                "step_id": "step-unknown",
                "model": "gpt-5",
                "provider": "openai",
                "status": "ok",
                "created_at": "2027-01-02T12:00:02Z",
                "latency_ms": 150,
                "input_tokens": 25,
                "output_tokens": 10,
                "cost_usd": Decimal("0.002"),
                "user_id": "user-unknown",
                "input": [{"role": "user", "content": "Private prompt"}],
                "output": {"role": "assistant", "content": "Private reply"},
            }
        )
        # 4. Null meta with legacy metadata on known planner_eval step
        sender.open_step(
            {
                "id": "step-null-meta",
                "job_id": "job-eval",
                "job_kind": "planner_eval",
                "kind": "step",
                "name": "null_meta_step",
                "started_at": "2027-01-02T12:00:04Z",
                "meta": None,
                "metadata": {"only": "legacy"},
            }
        )
        sender.close(timeout_s=5.0)

        by_id = {s["id"]: s for s in delivered}

        tool = by_id["tool-known"]
        self.assertEqual(tool["userId"], "user-sara")
        self.assertEqual(tool["input"]["prompt"], "[name] wants a job")
        self.assertEqual(tool["input"]["follow_up"], "[name] applied for this role")
        self.assertEqual(tool["input"]["contact"], "Reach her at [email] or [phone]")
        self.assertEqual(tool["input"]["api_key"], "[REDACTED_SECRET]")
        self.assertEqual(tool["input"]["tool_name"], "lookup_order")
        self.assertEqual(tool["input"]["technical_note"], "PostgreSQL 16 HTTP 503 retryable")
        self.assertEqual(tool["output"], "[name] applied for this role. Order 4500012345 processed with max_tokens=4000.")
        self.assertEqual(
            tool["metadata"],
            {
                "source": "introlee",
                "nested": {"applicant": "[name]", "email": "[email]"},
                "shared": "from_meta",
                "extra": "kept",
            },
        )

        unknown_step = by_id["step-unknown"]
        self.assertEqual(unknown_step["input"], {"left_out": NOT_KNOWN})
        self.assertEqual(unknown_step["output"], {"left_out": NOT_KNOWN})
        self.assertEqual(unknown_step["error"], NOT_KNOWN)
        self.assertNotIn("metadata", unknown_step)
        self.assertEqual(unknown_step["status"], "error")

        unknown_call = by_id["call-unknown"]
        self.assertEqual(unknown_call["input"], {"left_out": NOT_KNOWN})
        self.assertEqual(unknown_call["output"], {"left_out": NOT_KNOWN})
        self.assertEqual(unknown_call["model"], "gpt-5")
        self.assertEqual(unknown_call["tokensIn"], 25)
        self.assertEqual(unknown_call["tokensOut"], 10)
        self.assertAlmostEqual(unknown_call["costUsd"], 0.002)

        self.assertEqual(by_id["step-null-meta"]["metadata"], {"only": "legacy"})

    def test_unreachable_server_never_blocks_or_raises(self) -> None:
        def dead_transport(url, payload, headers, timeout_s):
            raise ConnectionRefusedError("connection refused")

        sender = CodeHandsSender(
            CodeHandsConfig(
                endpoint="http://127.0.0.1:1",
                api_key="cho_1234567890ab." + "e" * 64,
                enabled=True,
                flush_interval_s=0.02,
                max_retries=1,
                retry_backoff_s=0.01,
                max_queue_size=2,
            ),
            transport=dead_transport,
        )
        for i in range(5):
            sender.call({"id": f"c-{i}", "status": "ok"})
        sender.close(timeout_s=5.0)


if __name__ == "__main__":
    unittest.main()
