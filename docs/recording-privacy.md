# Recording privacy

Apply migration 102 before upgrading workers. For PostgreSQL, generate a random 32-byte key with `openssl rand -hex 32` and supply its 64 hex characters as `AP_EXECUTION_KEY` to every API and worker through your secret store. Drain pending runs and reviews before changing keys. Losing the key prevents recovery. Embedded databases generate a sibling .execution-key file unless configured explicitly. Protect it and back it up separately. In-memory installations use a process-local key.

## Workspace policy

Agency owners can GET or PUT `/v1/recording-policy` using the normal tenant context. PUT replaces the policy. The body cannot specify a tenant. PostgreSQL row security applies. Protect the deployment-wide API key as administrator access because legacy header authentication lets its holder choose a tenant and role.

Example policy

```json
{"disabled":["phone"],"fields":["customerName","internal_reference"]}
```

An empty object enables every detector. Optional categories are email, phone, name, ip, card, nationalId, gmail and slack. Custom fields ignore case and punctuation. Recognized credentials, passwords, authorization headers, cookies, API keys and OAuth tokens always remain masked. Avoid using protocol fields such as visit, costUsd or decision as custom fields because operational views read these values.

Patterns cover formatted US SSNs and Pakistani CNICs, IP addresses and Luhn-valid cards. Names require personal fields such as fullName. Company names and names in prose are ambiguous. Gmail addresses, header values and encoded parts are masked. Slack profiles and response URLs are masked while routing IDs remain available. Message text, subjects and errors are scanned. Unknown token formats, prose, binary data and sensitive JSON keys can evade pattern detection.

## Execution and replay

Run and node history, events, review history, feedback and workflow audit details use markers such as [REDACTED_EMAIL] and [REDACTED_SECRET]. Existing records and backups are unchanged. Operational input differing from history is sealed using AES-256-GCM and cleared on completion, failure or cancellation. Checkpoints and sensitive resume payloads use authenticated encryption for recovery. Encrypted checkpoints remain subject to normal retention. Attachments, source documents, external services and user-managed files have separate controls.

Replay reads history and never uses the source run's recovery ciphertext. Recorded email trigger output can supply derived values such as the sender domain. Replay rejects redacted historical inputs, prompts, answers or call results, or fails the affected box when it consumes a hidden field. Literal markers in business data can also cause a conservative rejection. Supply fresh inputs for a new live run if necessary.
