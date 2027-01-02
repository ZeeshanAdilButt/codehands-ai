# Observability

See what AI agents did, wherever they were built. A product sends each run of its agents here with a key, and people look at the steps, the cost and the errors in a dashboard. It is a module of its own: one Cloudflare Worker, one D1 database and one page. It does not need the Code Hands server.

```bash
pnpm install
pnpm observe    # builds the page and opens http://127.0.0.1:8795, with no sign-in and a database in .data/observe.sqlite
```

Press **Look at sample data**, or make a project, then a key on the **Connect** page.

## Who has which part

| Part | Files |
| --- | --- |
| Database, storage, dashboard | `migrations/`, `src/store.ts`, `src/span.ts`, `src/access.ts`, the `/api` routes in `src/app.ts`, `page/` |
| Public API, keys, connecting other products | the `/v1` routes in `src/app.ts`, `src/keys.ts` |

The `/v1` routes and the keys are a first draft. They work with the example on the Connect page, but have no tests of their own yet.

## The format

`src/span.ts` is the one place where the format is written down. Both sides use it, so change it there, together.

`POST /v1/traces` takes `{ "spans": [ ... ] }`, 1 to 500 of them and at most 8 MB. A span is one step of a run.

| Field | Needed | What it is |
| --- | --- | --- |
| `id` | yes | the step, up to 200 characters, unique in its run |
| `traceId` | yes | the run. The same for every step of it |
| `parentId` | | the step above it. The run itself has none |
| `name` | yes | up to 300 characters |
| `kind` | | `agent`, `model`, `tool`, `retrieval` or `step` (the default) |
| `status` | | `running`, `ok`, `error`, `cancelled` or `skipped`. Left out: `running` without `endedAt`, `error` with an `error`, otherwise `ok` |
| `startedAt` | yes | an ISO time with a zone, or milliseconds since 1970 |
| `endedAt` | | the same. Left out while the step is running |
| `provider`, `model` | | of a model call |
| `tokensIn`, `tokensOut` | | whole numbers |
| `costUsd` | | of this step alone. The steps are added up, so a parent must not repeat the cost of its children |
| `input`, `output` | | any JSON. Cut at 400,000 bytes each |
| `error` | | text. Cut at 10,000 bytes |
| `metadata` | | an object with anything else. Cut at 50,000 bytes |
| `userId` | | who the run was for. Use an id, never a name or an email. It is what "forget this person" looks for |
| `sessionId` | | the conversation the run belongs to |

A field that is not in this table is refused.

How steps are kept:

- **The same step can be sent again.** Send it at its start and again at its end, or try again after an error: it stays one step. The second time also needs `id`, `traceId`, `name`, `startedAt` and `kind`. Fields left out keep what they had.
- The order does not matter. A child may come before its parent, and a late `running` does not undo an end.
- A run takes its name, state and times from the step without a parent. Until that step is here the run shows as running.
- One wrong span refuses the whole request, with its place in the answer (`spans.3.startedAt: ...`). Nothing of it is kept.

## The storage

Every function takes the project first, and the project comes from the key, never from the request. All are in `src/store.ts`.

| Function | For |
| --- | --- |
| `putSpans(db, project, rows, now)` | saving. Make the rows with `SpansIn.parse(body).spans.map(toRow)` from `src/span.ts` |
| `listTraces(db, project, { range, status, q, flagged, cursor, limit }, now)` | a page of runs, newest first. Gives `{ traces, next }`; send `next` back as `cursor` |
| `getTrace(db, project, id)` | one run with its steps (the first 1,000), or `null` |
| `stats(db, project, '24h' \| '7d' \| '30d', now)` | the four numbers and their lines |
| `forgetUser(db, project, userId)` | removes every run a person is part of, gives the number |

`db` is D1 on Cloudflare (`c.env.DB`) and Node's own SQLite in tests: `openDatabase()` from `scripts/sqlite.ts` gives an empty one in memory.

## The routes

For other products, with `Authorization: Bearer cho_...` in `src/app.ts`:

| Route | Right of the key | Answer |
| --- | --- | --- |
| `POST /v1/traces` | `write` | `{ "received": 2 }` |
| `GET /v1/traces?range=&status=&q=&cursor=&limit=` | `read` | `{ "traces": [...], "next": "..." }` |
| `GET /v1/traces/:id` | `read` | the run with its `spans` |
| `GET /v1/stats?range=` | `read` | the numbers |
| `DELETE /v1/users/:id` | `erase` | `{ "removed": 3 }` |

Example `POST /v1/traces` payload:

```json
{
  "spans": [
    {
      "id": "step-1",
      "traceId": "run-123",
      "name": "order-agent",
      "kind": "agent",
      "startedAt": "2027-01-02T12:00:00Z",
      "endedAt": "2027-01-02T12:00:01Z",
      "tokensIn": 120,
      "tokensOut": 45,
      "costUsd": 0.004
    }
  ]
}
```

Keys (`cho_<id>.<secret>`) are scoped to one project and stored as SHA-256 hashes; full secrets are shown only at creation time. Before persistence, `src/redact.ts` redacts emails, phone numbers, Bearer/Basic tokens, API keys (`sk-`, `cho_`, `xox*`, `gh*`, `AIza`, `AKIA`), JWTs, and sensitive key-value secrets in `name`, `error`, `input`, `output`, `metadata`, and PII-shaped `userId` values.

Errors are `{ "error": "..." }`: 400 wrong body, 401 no working key, 403 the key lacks the right, 404, 413 too large, 500.

The dashboard calls `/api/...` and needs these to keep their shape: `keys()`, `makeKey()` and `revokeKey()` in `src/keys.ts`, used by the Connect page.

Not built for `/v1` yet: a limit on how often a key may call, and OpenTelemetry as a second format.

## Connecting Introlee

Read from the public code of `introlee-agents` on 2 January 2027. A synthetic-tested Python adapter lives in `apps/observe/integrations/introlee/codehands_sender.py` (`CodeHandsConfig`, `CodeHandsSender`), disabled by default (`enabled=False`) so nothing forwards live data without explicit Introlee team approval and configuration (`CODEHANDS_OBSERVE_URL`, `CODEHANDS_OBSERVE_KEY`, `CODEHANDS_OBSERVE_ENABLED=true`).

Every record goes through one object, `writer` in `app/observability/writer.py`, with three calls: `open_step(row)`, `close_step(id, fields)` and `call(row)` for a model call. A second sender can take the same calls. Their words and ours:

| Theirs | Ours |
| --- | --- |
| `row["id"]` | `id` |
| `job_id`, or the row's own `id` for a model call outside a job | `traceId` |
| `parent_id` of a step, `step_id` of a model call | `parentId` |
| kind `job`, `agent` | `agent` |
| kind `tool`, `data_call` | `tool` |
| any other kind, such as `approval` | `step`, with theirs in `metadata` |
| `call(row)` | kind `model`, with the model as `name` ("blocked model call" when there is none) |
| status `done` | `ok` |
| status `failed` | `error` |
| status of a model call other than `ok` (`rate_limited`, `key_rejected`, `error`) | `error`, with theirs and `error_class` in `error` |
| `created_at` and `latency_ms` of a model call | `startedAt`, and `endedAt` worked out from both |
| `input_tokens`, `output_tokens`, `cost_usd` | `tokensIn`, `tokensOut`, `costUsd` (theirs is a decimal: send a number) |
| `user_id`, `thread_id` | `userId`, `sessionId` |

Three things to watch:

1. **Personal data.** Names, emails and phone numbers are taken out inside `langsmith_write.py` (`_withheld`, `_withheld_call`, `_clean`, `_clean_metadata`, and `hide_secrets` in its client), after the writer is called. The raw rows still have them, also `user_name` and `user_email`. The new sender must go through the same functions.
2. `close_step` gives no name and no start time, and we need both. Keep the row of `open_step` until the step closes, as their writer does.
3. Their agents must never wait for us or fail because of us: send from a thread of its own, in batches, with a limit on what may wait, and log a failure.

When an account is deleted they call `delete_for_user` in `app/observability/repository.py`. Ours is `DELETE /v1/users/:id`.

Their pull requests go into `staging`, with signed-off commits (`git commit -s`).

## Who can look

Cloudflare Access signs people in on `observe.codehandsai.com`, and the Worker checks its token on every `/api` call. Until `ACCESS_TEAM` and `ACCESS_AUD` are set the dashboard answers 503. Everybody who can sign in sees every project: rights per project are not built.

## Publishing it

Not done yet. It needs the Cloudflare account of codehandsai.com.

1. `npx wrangler@4 d1 create codehandsai-observe`, and put the id it prints into `wrangler.jsonc`.
2. In Cloudflare Zero Trust, make an Access application for `observe.codehandsai.com` and choose who may sign in. Put the team address (`<team>.cloudflareaccess.com`) and the audience tag into `ACCESS_TEAM` and `ACCESS_AUD` in `wrangler.jsonc`.
3. In this folder: `pnpm build`, then `npx wrangler@4 d1 migrations apply codehandsai-observe --remote`, then `npx wrangler@4 deploy`.

Runs older than `RETENTION_DAYS` (90) are removed every night.
