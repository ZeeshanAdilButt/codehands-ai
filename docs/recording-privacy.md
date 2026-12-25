# Recording privacy

Follow the [PostgreSQL upgrade steps](deploy.md#required-postgresql-upgrade-before-migration-7) before upgrading workers. Core migration 7 also handles installations that applied the preview migration 102. For PostgreSQL, generate a random 32-byte key with `openssl rand -hex 32` and supply its 64 hex characters as `AP_EXECUTION_KEY` to every API and worker through your secret store. Keep the same key across restarts, restores and upgrades. Losing the key prevents recovery. Embedded databases generate a sibling .execution-key file unless configured explicitly. Protect it and back it up separately. In-memory installations use a process-local key. A PostgreSQL database chosen on the Database screen of the console or the desktop app uses the same .execution-key file in that data folder; a second computer on the same database needs a copy of the file.

## Workspace policy

Agency owners can GET or PUT `/v1/recording-policy` using the normal tenant context. PUT replaces the policy. The body cannot specify a tenant. PostgreSQL row security applies. Protect the deployment-wide API key as administrator access because legacy header authentication lets its holder choose a tenant and role.

Example policy

```json
{"disabled":["phone"],"fields":["customerName","internal_reference"]}
```

An empty object enables every detector. Optional categories are email, phone, name, ip, card, nationalId, gmail and slack. Custom fields ignore case and punctuation. Recognized credentials, passwords, authorization headers, cookies, API keys and OAuth tokens always remain masked. Avoid using protocol fields such as visit, costUsd or decision as custom fields because operational views read these values.

Patterns cover formatted US SSNs and Pakistani CNICs, IP addresses and Luhn-valid cards. Names require personal fields such as fullName. Company names and names in prose are ambiguous. Gmail addresses, header values and encoded parts are masked. Slack profiles and response URLs are masked while routing IDs remain available. Message text, subjects and errors are scanned. Unknown token formats, prose, binary data and sensitive JSON keys can evade pattern detection.

## Execution and replay

Run and node history, events, review history, feedback and workflow audit details use markers such as [REDACTED_EMAIL] and [REDACTED_SECRET]. A review opened by its id shows the real values only while it waits for an answer. So that the same correction sent twice is not refused, a keyed fingerprint of a correction with hidden values is kept with the review until its run data is removed; a correction with a credential or a custom hidden field gets none. Existing records and backups are unchanged. Operational input differing from history is sealed using AES-256-GCM and cleared on completion, failure or cancellation. Checkpoints and sensitive resume payloads use authenticated encryption for recovery. When a parallel for-each is picked up again and a finished box had returned a credential or a custom hidden field, the run stops with a clear message, because that value is never stored. Encrypted checkpoints remain subject to normal retention. Attachments, source documents, external services and user-managed files have separate controls. The agency can open the original of a document from the page of the run it came with: that shows the file as it is, with the values the page hides, and each opening is written to the audit log (`document.opened`). Clients and guests cannot.

The operational actor columns retain the signed-in identity for accountability. Dedupe keys retain their original format independently of policy. Treat the database and audit access as sensitive.

Replay and scoring use encrypted differences for PII in source inputs, necessary event values, run outputs and expected values. These differences are bound to tenant, record and purpose. Public records remain masked. Credentials and custom secret markers cannot be recovered by replay. Replay never uses the source run's recovery ciphertext. Recorded email trigger output can supply derived values such as the sender domain. A replay stops when it needs an unavailable input, prompt, answer or call result. Older placeholders cannot recover missing data. Matching placeholders never earn credit in a test. When the expected output of a test case is edited, a marker left in its place keeps the value it hides; one that can no longer be matched is refused. The input of a test case that a person types or imports is stored as given, so use made-up data there. Literal markers in business data can also cause a conservative rejection. Supply fresh inputs for a new live run if necessary.

## Test cases kept from a run

**Keep as a test case of this step** writes what one box was given, gave and received from models and tools into `components/<box>/tests/recorded.yaml` of the client folder, with the real values. The project commits that file, so whoever can read the repository can read them. When the run holds hidden values the console says so and saves only after a yes. Recognized credentials and custom hidden fields stay as markers. To keep real values out of the repository, do not save that run, or edit the file before you commit.
