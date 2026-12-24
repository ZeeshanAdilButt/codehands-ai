# Connectors and document reading

Branch `feat/connectors`. Everything here sits behind the existing ports (`Http`, `Database`, `Mailbox`, `Tool`, `Documents`), so a component never sees a URL, a driver or a secret. Every outside call goes through the harness recorder, so replay answers it from the record and never calls the real system. No test calls a real system: they use a stub `fetch`, fake pools, a fake IMAP session, in-memory MCP transports, a local stdio MCP server and a local HTTP server on 127.0.0.1.

Code lives in two new packages: `packages/connectors` (layer rule: imports `core` and `ports` only) and `packages/documents` (also may import `connectors`, for the migration helper). Apps wire them in `apps/control-api/src/platform.ts`.

## How a connector is chosen

A row on the Connections screen has a `kind`. The connection factory picks the driver by kind and hands it the non-secret `settings` and the secret string from the vault. Secrets are either a plain string (token, API key, `user:password`) or a JSON object with named parts. `connectorDrivers()` registers these kinds:

| Kind | Port | What it is |
| --- | --- | --- |
| `rest` | Http | Any REST API with four auth styles |
| `gmail` | Http | Gmail API, plus the uniform `POST /send` and `POST /label` |
| `smtp` | Http | SMTP send, plus IMAP flag and move, same `POST /send` |
| `hubspot` | Http | HubSpot CRM |
| `odoo` | Http | Odoo 19 JSON-2 API |
| `business-central` | Http | Dynamics 365 Business Central API v2.0 |
| `mysql`, `mssql`, `sql-postgres` | Database | Generic SQL, read-only unless the row says otherwise |

Verification status used below: **docs** means the endpoint, auth and limits were read from the vendor's official documentation on 2026-11-15 and the code follows it; **tests** means behaviour is tested against a fake; **not live** means it has never run against a real account. Nothing here is **live**. Every connector needs the owner's real account and keys for a first live run (see the end).

## Generic REST (`rest`)

`packages/connectors/src/rest.ts`, `auth.ts`. Settings: `baseUrl`, `auth: { type, ... }`, optional `headers`, `timeoutMs`, `maxRetries`, `allowHosts`.

| Auth style | Settings | Secret |
| --- | --- | --- |
| `api_key` | `in: header or query`, `name` | the key |
| `bearer` | | the token |
| `basic` | `username` (optional) | `user:password`, or the password |
| `oauth2_client_credentials` | `tokenUrl`, `clientId`, `scope`, `audience`, `clientAuth: body or basic` | the client secret, or JSON with `clientId` and `clientSecret` |
| `oauth2_refresh` | `tokenUrl`, `clientId`, `scope` | JSON with `clientSecret` and `refreshToken` |

Behaviour: tokens are cached until a minute before expiry and fetched once at a time; a 401 drops the cached token and retries once; 429 waits for `Retry-After` (or backs off) and retries, and gives up when the wait is over 30 s so the run's own retry takes over; 502, 503 and 504 retry for GET, PUT, DELETE and for POSTs that carry an idempotency key; a full URL on a host outside `allowHosts` (default: the base URL's host) is refused; token errors never echo the secret. Status: tests.

## SQL (`mysql`, `mssql`, `sql-postgres`)

`packages/connectors/src/sql.ts`. The secret is the connection string. Placeholders are always `$1, $2` in components; the connector rewrites them (`?` for MySQL, `@p1` for SQL Server). Settings: `readOnly` (default true), `maxRows` (default 10,000, over it the query fails and asks for a limit), `timeoutMs`.

Read-only is enforced twice:

1. A dialect-aware text check: exactly one statement, starting with `select`, `with`, `show`, `describe`, `explain`, `values` or `table`, with no writing keyword, no `SELECT INTO`, no row-locking read, no `EXPLAIN ANALYZE`, and a deny list of side-effect functions per dialect (`pg_sleep`, `set_config`, `sleep(`, `load_file`, `xp_`, `openrowset`...). It is conservative: it may refuse a harmless query, and it is not the only guard.
2. The database: Postgres runs `BEGIN READ ONLY`, MySQL runs `START TRANSACTION READ ONLY` ([MySQL reference manual](https://dev.mysql.com/doc/refman/8.4/en/commit.html)). **SQL Server has no read-only transaction**, so read-only there rests on the text check plus a login that only has `db_datareader`. Say so when a client sets one up, and give the connector such a login.

Libraries: `pg`, `mysql2`, `mssql` (loaded only when a connection of that kind is used). Status: tests (Postgres against embedded PGlite through the real driver code, MySQL and SQL Server against fake pools that check the SQL and parameters), not live.

## Email

Sources: [Gmail API reference](https://developers.google.com/workspace/gmail/api), [push notifications](https://developers.google.com/workspace/gmail/api/guides/push), [quota](https://developers.google.com/workspace/gmail/api/reference/quota), [IMAP RFC 3501](https://www.rfc-editor.org/rfc/rfc3501), imapflow and nodemailer docs.

### Gmail (`gmail`)

Auth: OAuth 2.0 with a refresh token the owner obtains once through Google's consent screen (the code only uses it). Secret JSON: `{ clientId, clientSecret, refreshToken }`. The token endpoint is `https://oauth2.googleapis.com/token`.

Scopes: `gmail.readonly` to read, `gmail.modify` to read and label (it covers read), `gmail.send` to send. These are restricted scopes, so a Google app that serves other people's mailboxes needs Google's verification and security assessment; the owner's own Workspace can use an internal app.

What it does:

- **Poll.** The first poll lists by a Gmail query and stores the mailbox history id taken before the list; later polls call `users.history.list` with `startHistoryId` and `historyTypes=messageAdded`, fetch each new message once (`format=raw`) and parse it. A 404 on the history (too old) falls back to a full sync. The cursor moves only after every message was read, so a crash repeats messages and never skips one.
- **Watch.** `users.watch` registers a Pub/Sub topic; Gmail then pushes `{ emailAddress, historyId }` (base64) to the subscription. The watch expires after 7 days; call `watch` daily. `parsePubSubPush` decodes the push; the push endpoint must be protected by the owner (Pub/Sub push authentication). Polling alone works without Pub/Sub.
- **Dedupe key.** `RawEmail.messageId` is the RFC 822 `Message-ID` header, which ingress already uses as the run's dedupe key. A message with none gets a stable synthetic id.
- **Label.** `POST /label` with label names; missing user labels are created; system labels such as `UNREAD` pass through.
- **Send.** `POST /send` builds the RFC 822 message and calls `users.messages.send`. The Message-ID is fixed from the run and box, and before sending the connector searches `rfc822msgid:` so a repeated step does not send twice.

Limits (quota page): 6,000 units per user per minute and 1,200,000 per project; `messages.get` costs 60 with `format=raw`, `list` 5, `modify` 5, `send` 100, `history.list` 2, `watch` 100. A 50-message poll is about 3,000 units, so keep `maxPerPoll` and the poll interval in mind. Status: docs, tests, not live.

### IMAP and SMTP (`smtp`, plus an IMAP mailbox)

IMAP reads by UID with `imapflow`; the cursor is `UIDVALIDITY:lastUid` and a changed UIDVALIDITY restarts (ingress dedupes by Message-ID). Optional `\Seen` marking. `POST /flag` and `POST /move` act on a UID. SMTP sends through `nodemailer`. Auth is a password or app password in the vault (`user` in settings). SMTP cannot ask "was this already sent", so a crash between send and record can send twice; the fixed Message-ID lets the receiver deduplicate. Gmail and Microsoft 365 turned basic auth off for most accounts, so use the Gmail connector or an app password where the provider allows one. Status: tests (fake IMAP session, JSON transport), not live.

### Components

`actions/send-email` (any mail connection, dry-run safe) and the existing `triggers/email`. Mailboxes are wired to ingress with `pollMailbox(tenant, source, mailbox)`.

## Business systems

### HubSpot (`hubspot`)

Sources: [CRM objects API](https://developers.hubspot.com/docs/api-reference/crm-contacts-v3/guide), [Search API](https://developers.hubspot.com/docs/api-reference/search/guide), [usage guidelines](https://developers.hubspot.com/docs/developer-tooling/platform/usage-guidelines).

Auth: `Authorization: Bearer <token>`: a private app token or an OAuth access token. Secret: the token. Note: HubSpot stopped allowing new legacy private apps on 26 October 2026; new installs use its developer platform and OAuth, and the token goes in the same header. Scopes: `crm.objects.contacts.read/write`, `crm.objects.companies.read/write`, `crm.objects.deals.read/write` as needed.

Limits: private apps 100 requests per 10 s (Free and Starter) or 190 (Professional and Enterprise), daily 250,000 / 625,000 / 1,000,000 per account; public OAuth apps 110 per 10 s per installing account; Search 5 requests per second, 200 results per page, 10,000 results per query; batch endpoints 100 records. 429 carries `X-HubSpot-RateLimit-*` headers. The client spaces search calls 200 ms apart, upserts in batches of 100 and backs off on 429.

API version: the client uses the stable `/crm/v3/objects` paths; HubSpot's docs now show date-versioned paths (`/crm/objects/2026-09/...`). `HubSpotClient` takes `apiPath` to switch. Status: docs, tests, not live.

### Odoo (`odoo`)

Source: [External JSON-2 API, Odoo 19](https://www.odoo.com/documentation/19.0/developer/reference/external_api.html).

`POST {base}/json/2/<model>/<method>` with a JSON object of the method's named arguments; `Authorization: bearer <API key>`; `X-Odoo-Database` when one server hosts several databases. The API key belongs to a user, so use a dedicated integration user with only the rights it needs. Settings: `baseUrl`, `database`. Secret: the API key. The older `/xmlrpc` and `/jsonrpc` endpoints are deprecated and scheduled for removal in Odoo 22 (Odoo Online 21.1), so they are not used. Limits: none documented (it depends on the deployment); set `rateLimitPerMin` on the connection. `createSaleOrder` makes a draft `sale.order` with `client_order_ref` as the PO number and returns the existing order if that PO already exists for the customer. Status: docs, tests, not live. The JSON-2 API needs Odoo 19 or later.

### Dynamics 365 Business Central (`business-central`)

Sources: [API v2.0](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/), [service-to-service authentication](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/administration/automation-apis-using-s2s-authentication), [operational limits](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/administration/operational-limits-online), [API limits](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/dynamics-rate-limits), [create salesOrders](https://learn.microsoft.com/en-us/dynamics365/business-central/dev-itpro/api-reference/v2.0/api/dynamics_salesorder_create).

Auth: OAuth 2.0 client credentials. In Microsoft Entra register an app, grant the application permission Dynamics 365 Business Central `API.ReadWrite.All`, create a client secret; in Business Central open "Microsoft Entra Applications", add the client id, set it Enabled and give it permission sets (never SUPER). Token URL `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token`, scope `https://api.businesscentral.dynamics.com/.default`. Settings: `tenantId`, `environment`. Secret JSON: `{ clientId, clientSecret }`. Base: `https://api.businesscentral.dynamics.com/v2.0/<environment>/api/v2.0`, then `/companies(<id>)/<entity>`.

Limits: per user 6,000 OData requests in a 5 minute sliding window, 5 concurrent, 100 connections, 95 queued; 20,000 entities per page maximum; 10 minutes per request then 504; 429 means back off (the connector retries with Retry-After). `PATCH` needs `If-Match` (the client sends `*`). `createSalesOrder` uses a deep insert (order and lines in one request, as the limits page recommends), `externalDocumentNumber` for the PO number, and checks for an existing order first. Entity paging follows `@odata.nextLink`. Status: docs, tests, not live.

### Components

`actions/http-request` calls a path on any named HTTP connection (REST, HubSpot, Odoo, Business Central); non-GET calls stay off during replay and carry the idempotency key. The typed clients (`HubSpotClient`, `OdooClient`, `BusinessCentralClient`) are for new components that want more than a raw path.

## MCP

Source: [Model Context Protocol](https://modelcontextprotocol.io) and the official TypeScript SDK `@modelcontextprotocol/sdk`.

- **As a tool source.** `connectMcp({ name, server: { type: 'stdio', command, args, env } | { type: 'http', url, headers }, allow? })` connects, lists tools and returns platform `Tool`s named `mcp.<name>.<tool>`. A box calls them with `code/call-tool` (`ctx.tools.call`), so each call is a `call.tool` event with input, output and timing, and replay serves it from the record (tested: the server is closed before the replay). `allow` limits which tools workflows can reach; tools without a `readOnlyHint` say so in their description. A tool error becomes a box error. Pass the sources' tools to `createPlatform({ extraTools })`.
- **As a server.** `createJiffyMcpServer` exposes the platform's tools plus `jiffy_start_run`, `jiffy_get_run`, `jiffy_list_reviews` and `jiffy_answer_review`. `pnpm mcp` runs it on stdio, or `pnpm mcp --http 8788 --token <secret>` on Streamable HTTP at `/mcp` (bearer token required, never open, stateless). Every call is written to `audit_log` as `mcp.call`.
- Status: tests with stdio, Streamable HTTP and in-memory transports. Not tried with a real third-party client such as Claude Code.

## Addresses that are never called

Every HTTP call to an address a person typed (the `fetch`, `rest` and named connectors, token addresses, MCP sources, alert and review webhooks) goes through one check, `guardedFetch` in `packages/ports/src/outbound.ts`. Link-local and cloud metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `metadata.google.internal` and the like) are refused, also as the target of a redirect. A redirect to another host drops the authorization and other custom headers. A `fetch` connection sends its secret only to the host of its `baseUrl`, so it needs one. Private networks and localhost stay allowed. A name that resolves differently between the check and the connect is not covered: on a cloud host, block the metadata address at the firewall as well.

## People outside the console

`packages/connectors/src/humans`. The Review box already writes a row in `reviews` and pauses the run. The `ReviewDispatcher` reads open reviews and sends them where a **route** says (`review_routes`: by workflow and box, a list of steps with minutes, kind `ask`, `remind` or `escalate`, a channel and a recipient). One `tick(tenant)` sends every step that is due and not yet sent (a claim row per review and step makes it safe to run often and from several workers). Run it with `startReviewDispatch` or from the worker loop. Answers call the same `answerReview` the console uses, which is idempotent: a second answer on another channel is told "Already answered".

| Channel | How it reaches the person | How the answer comes back |
| --- | --- | --- |
| Slack | `chat.postMessage` with Block Kit buttons Approve, Change, Reject | Interactivity request to `POST /hooks/slack`, verified with the signing secret (`v0=HMAC-SHA256("v0:ts:body")`, timestamp within 5 minutes). Change opens a modal (`views.open`) and the submission carries the corrections. The message is updated to show who answered |
| Email | A mail connection (`POST /send`) with three signed links | `GET /hr/<token>/<action>` shows a confirm page and changes nothing (mail scanners open links); the form `POST`s the answer. Links are HMAC signed and expire (default 14 days) |
| WhatsApp | WhatsApp Business Cloud API reply-button message: three buttons, titles under 20 characters, body under 1,024 | Webhook `POST /hooks/whatsapp` verified with `X-Hub-Signature-256` (HMAC-SHA256 of the raw body with the app secret); `GET` answers the `hub.challenge`. Approve and Reject answer at once; Change replies asking for corrections and the next text from that number answers with them |

Change means "approve with these corrections": the answer has `decision: approved` and `changes`, which the Review box merges into the data and the platform records as feedback (the data flywheel). Corrections are JSON or `field = value` lines.

Sources: [Slack signing](https://docs.slack.dev/authentication/verifying-requests-from-slack), [block_actions payload](https://docs.slack.dev/reference/interaction-payloads/block_actions-payload), [chat.postMessage](https://docs.slack.dev/reference/methods/chat.postMessage) (scope `chat:write`, about one message per second per channel), [views.open](https://docs.slack.dev/reference/methods/views.open), Meta's [reply buttons](https://developers.facebook.com/docs/whatsapp/cloud-api/messages/interactive-reply-buttons-messages) and webhook documentation.

Two WhatsApp points were verified only partly and need a check on the first live run: Meta's pages moved and the pages I could read did not state the signature header or the 24-hour window rule in full. The code follows the documented reply-button format and Meta's conventions (`X-Hub-Signature-256`, `hub.challenge`; free-form and interactive messages only inside the 24-hour customer service window, templates outside it). The template fallback (a template with three quick-reply buttons whose payloads are the button ids, triggered when Meta answers a re-engagement error) is the least verified part. Status: docs (partly for WhatsApp), tests, not live.

Access: a route can list `allowedUsers` (Slack user ids, emails, phone numbers); anyone else is refused. Without a list, whoever holds the signed link or is in the chat the message went to can answer.

## Reading documents

`packages/documents`. The rule: keep the original, text per page, which reader was used, what was extracted from which page, and a link from every field back to its page.

### What is stored

`document_reads` (one row per distinct content: storage key of the original, sha-256, reader and version, whether OCR was used, page count, warnings), `document_pages` (text per page, page size, every text block with its box or cell), `document_fields` (per extracted field: value, page, box or cell, and how it matched: `span`, `line` or `none`). The original stays in object storage where ingress put it. Reading the same bytes twice returns the stored result.

### Readers

| Reader | Files | Notes |
| --- | --- | --- |
| Docling (preferred) | PDF, Word, Excel, images | Layout, tables, boxes, OCR for scans and bitmap regions. Python, run as a child process on a temporary copy: `packages/documents/python/docling_read.py` |
| `pdfjs` (pdf.js) | text PDFs | Pure JavaScript. Items grouped into lines by baseline, wide gaps kept as spaces so columns stay apart, a box per item. A page with no text layer gets a warning, not empty text |
| `mammoth` | .docx | One logical page in reading order, no positions (a Word file has no fixed pages without rendering) |
| `exceljs` | .xlsx | One page per sheet, a row per line (tab separated), each cell a block with its address (`B7`) |
| `plain` | text, CSV | |

The chain (`ReaderChain.fromEnv`) tries Docling when `DOCLING_PYTHON` is set and importable, falls back to the pure JavaScript reader with a warning saying why Docling did not run, and fails with a clear "needs OCR" error for images and scans when Docling is missing, instead of returning empty text. Old binary `.doc` and `.xls` need Docling.

### Setup

Docling installs in a Python environment outside the repo. Disk is the cost (torch and models are several GB), so keep it off a small drive:

```
python -m venv C:\work\ap-docling-venv
C:\work\ap-docling-venv\Scripts\python -m pip install docling --extra-index-url https://download.pytorch.org/whl/cpu
set DOCLING_PYTHON=C:\work\ap-docling-venv\Scripts\python.exe
set DOCLING_HF_HOME=C:\work\hf        (where the model files go; optional)
```

The first read downloads Docling's layout and OCR models from Hugging Face, so it needs network once. `DOCLING_TIMEOUT_MS` (default 10 minutes) bounds a read.

State in the build environment (2026-11-15): Docling 2.150.1 installed in `C:\work\ap-docling-venv` (CPU torch; the venv is several GB), models cached in `C:\work\hf` (about 500 MB). With `DOCLING_PYTHON=C:\work\ap-docling-venv\Scripts\python.exe DOCLING_HF_HOME=C:\work\hf`, `packages/documents/test/docling.test.ts` ran against the real install: the PDF order was read with layout and table cells, with row positions within 12 points of the pdf.js reader, and the scanned image of the order (`po-3107-scan.jpg`) was OCRed to text containing the PO number, SKUs and customer. Both passed. Reads are slow on a CPU (about 1 to 3 minutes each on a loaded machine, a lot of it first-load of torch), so Docling suits an async worker, not an inline request. One run died with a Windows out-of-memory error while other jobs shared the machine; the chain then reports "needs OCR" with the cause instead of returning empty text. Those tests are skipped when `DOCLING_PYTHON` is not set, so the normal suite never needs Docling.

### In a workflow

`convert-to-text` keeps its name and `{ text }` answer, so existing workflows and recorded runs are unchanged; for PDF, Word, Excel and scans it now also returns `documentId`, `reader`, `ocr`, `pages` and `warnings`. `code/attachment-text` passes those on. `code/link-fields` takes `documentId` and the extracted fields and saves where each one sits; fields found nowhere on the pages come back in `missing` (a decision box can send those to a person: the model may have made them up). `workflows/order-intake-documents/workflow.yaml` is order intake with that one extra box; `tests/order-intake-pdf.test.ts` runs it on a synthetic PDF order (`fixtures/documents/po-3107.pdf`, generated by `packages/documents/scripts/make-sample-order-pdf.ts`, with Word and Excel versions made by `make-office-fixtures.py`) end to end.

Matching is on text in reading order, a place is used once so two lines with the same quantity map to their own rows, and numbers match their printed forms (`45` finds `45.00`). It is a heuristic: it finds where a value is printed, not that the model read the right row.

## What needs the owner

Real accounts, keys and one-time consents. None of these were used or needed to build this.

| Item | What to do |
| --- | --- |
| Gmail | A Google Cloud project, OAuth client, the one-time consent for the mailbox (scopes above), the refresh token in the vault. For push: a Pub/Sub topic and a protected push endpoint. Google verification if it serves other people's mailboxes |
| IMAP and SMTP | Host, user and an app password per mailbox |
| HubSpot | A private app token or an OAuth app, with the scopes above |
| Odoo | An Odoo 19 database, a dedicated integration user and its API key |
| Business Central | An Entra app registration, a client secret, the app added on the "Microsoft Entra Applications" page with permission sets |
| SQL | A read-only login per database (required on SQL Server) and connection strings in the vault |
| Slack | A Slack app with `chat:write`, Interactivity on with the public URL of `/hooks/slack`, the bot token and the signing secret |
| WhatsApp | A Meta business account, a phone number id, a permanent token, the app secret, a verify token, the webhook URL, and an approved template for contacting people outside the 24-hour window |
| Public URL | The control API must be reachable by Slack, Meta and email recipients for the answer links |
| MCP clients | A token for the HTTP endpoint, and a real client to try it with |
| Docling | The disk space and the first-run model download, then `DOCLING_PYTHON` |
