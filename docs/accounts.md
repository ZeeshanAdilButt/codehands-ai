# Accounts, roles and workspaces

How people get into Code Hands AI and what each of them can touch. This replaces the old stub where the caller named their own role in a header. The routes are in [api.md](api.md).

## The model

- **One agency per installation.** The agency is us: the people who build and run agent systems.
- **One workspace per client.** A workspace is a tenant. Every tenant table has a `tenant_id` and Postgres row-level security (RLS), so the database itself refuses another client's rows. A workspace has a name, a status (`active` or `suspended`), a contact email and a switch `allowPrompts`.
- **A person** has an account (email, name, password hash) and one or more **seats**. A seat is a role, and for client roles a workspace.

| Role | Scope | In short |
| --- | --- | --- |
| `agency-owner` | all workspaces | everything, including people, workspaces, models, budgets, going live |
| `agency-builder` | all workspaces | builds: workflows, bundles, connections, tests, runs. Cannot put a bundle on `live` or `canary`, manage people or workspaces, change models or budgets, purge data |
| `client-admin` | their workspace | the client view, review answers, runs, replays and cancels, tests, memories, their own people. Prompts only if the workspace allows |
| `client-staff` | their workspace | the client view, answers the review queue, starts runs, proposes memories |

The agency sees all its clients. A client user sees only their workspace: asking for another one is `403`, and an unknown one looks the same.

## Where the checks are

1. `apps/control-api/src/permissions.ts` gives every route one gate: `public`, `session`, or a permission.
2. `apps/control-api/src/auth.ts` runs before every `/v1` handler: it finds the route's gate, authenticates, picks the workspace, and checks the role holds the permission. A route with no entry is refused (`503`), so a forgotten route is never open.
3. `packages/services/src/accounts/roles.ts` holds the matrix (permission to roles) and the rules for who may grant which role.
4. Handlers do not test roles. The few that narrow lists (members, invitations) use the caller's seats. The extra rules are in their handlers: only an owner puts a bundle on `live` or `canary`, only those who build start a version that is not live, and a replay with its own prompt text needs `prompts.write`.
5. RLS in Postgres is the backstop: services use a handle bound to the tenant from step 2, and the database enforces it even if a handler had a bug.

Tests: `tests/accounts.test.ts` (accounts, matrix, grants), `tests/auth-api.test.ts` (sign-in over HTTP, and every route against every role and the machine key, 300 pairs, plus a check that no route lacks a gate), `tests/client-view.test.ts` (what clients see and cannot see), `tests/oauth.test.ts`, `tests/smtp.test.ts`.

## Passwords and sessions

- Passwords are hashed with **scrypt** (N=2^15, r=8, p=1, 16 byte random salt, 64 byte key), built into Node, no native module. The cost is stored in the hash, so it can be raised and old hashes are upgraded at the next sign-in. Passwords are normalised (NFKC) before hashing.
- A password must be 12 to 200 characters, not a common one, not just a few repeated characters, and must not contain the email name. Length matters more than symbols.
- Sign-in answers the same for a wrong password and an unknown email, and does the same work for both.
- **Guessing is limited.** After 8 wrong passwords for one email, or 64 from one address, within 15 minutes, further tries answer `429` until the window passes. A try is counted before the password is checked, so tries sent at the same moment cannot all get in. Unknown emails are counted like real ones, so a lock says nothing about who has an account. The same count covers the current password when changing it and the password asked for when an existing account accepts an invitation. A password reset lifts the lock on that email at once. Sessions that are already signed in are not affected. The counts are in memory, per process: a restart clears them and a second API replica counts its own.
- **The address** is the connection's. `x-forwarded-for` is believed only when the connection comes from this machine or a private network (the proxy next to the server, such as Caddy in docker compose), and only its last entry. A server that people on the same private network reach directly, with no proxy, would let them write that header: the per-email limit still holds there.
- Asking for a password reset answers after the same short time whether or not the email has an account, so a slow mail server does not show which addresses are real. A person who may invite can still learn from their invitation link whether an address already has an account.
- A session is a random token (`jfs_...`). Only its SHA-256 hash is stored. It lives 7 days idle and 30 days at most. A password change or reset ends the other sessions; disabling a user ends all of theirs.
- The token travels as an HttpOnly, SameSite=Lax cookie (Secure when the console address is https) or as a bearer token. A cookie used for a write from a foreign `Origin` is refused.
- Every sign-in, failed sign-in, password change, invitation, role change and so on writes a row to `account_events` (the owner reads it at `GET /v1/account-events`).

## Two-step sign-in

A person can add a second step: a six digit code from any authenticator app (TOTP, RFC 6238: SHA-1, 6 digits, 30 seconds). **The server's clock must be right**, or every code is refused.

- Every way of signing in ends at one gate: password, first-run setup, accepting an invitation, GitHub and Google. They give no session until the code is given. There are two exceptions: the desktop app, which has no sign-in screen and proves itself with a secret of its own launch, and a guest visit, which only reads sample data.
- Turning it on asks for the current password, shows a key, and takes effect only once a code from that key is right. The other sessions end then.
- Ten **recovery codes** are shown once. Each works once, in the same field as the app's code. Only their hashes are kept.
- A code works once. A sign-in step lasts 10 minutes and takes 5 tries; an account takes 10 wrong codes an hour, counted in the database.
- The key is sealed (AES-256-GCM) before it is stored. A server needs `AP_ACCOUNT_KEY` (at least 24 random characters; keep a copy outside the server; every process on the same database needs the same value). The local console makes `account.key` in its data folder; pointed at a server's database it needs the server's `AP_ACCOUNT_KEY`. Without a key nobody can turn two-step sign-in on. With a different key the app codes stop working (`secret_unreadable`), recovery codes still do, and the owner can reset the person.
- **Requiring it.** An owner sets one rule for the installation: `off` (the default), `agency` (everyone with an agency seat) or `everyone` (`PUT /v1/security/two-factor`). The owner must have it on first. Turning it on signs out everyone it covers who has not set it up; they set it up at their next sign-in (whoever knows the password at that moment binds their own phone, which the sign-in log shows and an owner can reset). A covered person cannot turn it off. `pnpm ops two-factor-off` sets the rule back to `off` from the server.
- **A lost phone and lost recovery codes:** another owner resets the person (`POST /v1/users/:id/two-factor/reset`). For the only owner, run this on the server: `pnpm ops two-factor-reset --email you@agency.example` (in compose: `docker compose run --rm api pnpm ops two-factor-reset --email ...`). It needs no `AP_ACCOUNT_KEY`. The person then signs in with the password and sets it up again. With the embedded database, stop the app first.
- The machine key and the MCP token are keys, not people: they have no second step. Leave `AP_API_KEY` empty when it is not used.

## Becoming the first owner

A fresh installation has no users. Either:

```bash
# on the server, password from the environment so it never shows in a process list
AP_OWNER_PASSWORD='...' pnpm ops create-owner --email you@agency.example --name "Your Name"
```

or open the console and use first-run setup (`POST /v1/auth/setup`). When `AP_SETUP_TOKEN` is set, setup needs that value too, so nobody who finds the address first can claim the installation. Both work only while there are no users (the CLI takes `--another` to add a second owner).

## Invitations

An owner invites anyone: `{ email, role, workspace }`. A client admin invites `client-admin` or `client-staff` into their own workspace only. The answer holds the link. With an SMTP connection it is also emailed; without one it is only in the answer and in the outbox. The person opens `{AP_CONSOLE_URL}/accept-invite?token=...`, sees the workspace and role, and sets a password, or signs in with GitHub or Google using the same email.

- The link works once, for 7 days; a newer invitation to the same email and workspace cancels the older one; an owner or client admin can revoke it.
- Only the hash of the token is stored.
- An email that already has an account must prove it with that account's password (or with OAuth) to accept. Holding the link alone never attaches a seat to someone else's account.
- You cannot change or remove your own seat, and the agency can never be left without an active owner.

## Password reset

`POST /v1/auth/password-reset/request` always answers `202`, so it cannot be used to find out who has an account. At most 5 requests per email per hour.

- **With SMTP**: the link is emailed. The message is not kept; the outbox keeps only messages that were not sent.
- **Without SMTP** (a laptop, a first install): the link is held in the outbox. The owner sees it at `GET /v1/outbox` or with `pnpm ops outbox`, and can also make one by hand: `POST /v1/users/:id/reset-link` or `pnpm ops reset-link --email x`. The owner gives the link to the person. If the owner is the one locked out, `pnpm ops reset-link` on the server does it, because whoever holds the database holds the installation.
- The link works once and for one hour. Using it ends every session of that person.

## Email (SMTP)

Set `SMTP_URL` and `SMTP_FROM`:

| URL | Meaning |
| --- | --- |
| `smtps://user:pass@host:465` | encrypted from the start |
| `smtp://user:pass@host:587` | STARTTLS (the default for `smtp://`); refuses to continue, and never sends the password, if the server does not offer it |
| `smtp://host:25?security=none` | plain text, for a relay on the same machine; credentials are refused for a remote host |

The client is `packages/adapters/src/mail.ts`, with no dependencies: EHLO, optional STARTTLS, AUTH PLAIN or LOGIN, one message per connection, base64 body, header injection stripped. It is tested against a local fake server (plain text, refused recipient, STARTTLS missing). The TLS paths use Node's `tls` module and have not been tried against a real provider. If a send fails, the link is kept in the outbox with the error, so the invitation or reset is not lost.

## Sign in with GitHub or Google

Optional. Create an OAuth app with each provider, register the redirect address `{AP_PUBLIC_URL}/v1/auth/oauth/github/callback` (or `.../google/callback`), and set `AP_GITHUB_CLIENT_ID` and `_SECRET` (or the Google pair). The sign-in page reads `GET /v1/auth/status` to know which buttons to show.

- Authorization code flow with PKCE (S256). The state is random, stored hashed, single use, and expires in 10 minutes. The place to go afterwards must be a path on this site.
- Only an email the provider marks **verified** counts. A provider never creates an account alone: the email must already have an account, or the person must come with an invitation sent to that same email (a mismatch is refused and the invitation stays pending).
- After the first sign-in the provider account id is linked, and later sign-ins use the id (an email change at the provider does not matter).
- A disabled user cannot sign in this way either.
- Tests use a stand-in for the provider's three endpoints. No real GitHub or Google call has been made.

The way back from the provider is accepted only in the browser that started: the start also sets a short-lived `HttpOnly` cookie holding the state. Connecting a Gmail account works the same way, so the address from `GET /v1/oauth/google/email/start` has to be opened in the browser that asked for it. The desktop app is the exception: it asks Google to answer in the computer's own browser, so there only the one-time state is checked. `AP_PUBLIC_URL` must be the address people actually use, or the cookie does not come back. On the local console that address is `http://127.0.0.1:8788`, not `localhost`.

## What a client user sees

Client users get the client view (`/v1/client/...`), the review queue and run starts. They do not get workflows, wiring, components, prompts, connections, models, budgets, monitoring, raw runs (which hold every recorded call), the queue, or other workspaces. A client admin gets prompts only when the owner switches `allowPrompts` on for that workspace.

## Guests

With `AP_GUEST_LOGIN=1` the sign-in page also offers **Continue as guest**, for someone who wants to see the product without an account. It is off by default. Start the server again after changing it. With Docker that is `docker compose up -d`; `docker compose restart` keeps the old setting.

- A guest sees the client view of one workspace, `guest-sample`, that is made for this and holds sample orders only. Its models and its ERP are stand-ins, so a visit costs nothing and reaches no other system. The sample orders come in again when they are 5 days old.
- A guest can call a short list of reading routes and nothing else (`GUEST_MAY` in `apps/control-api/src/auth.ts`), because every guest shares one account. Who answered a sample review, what they wrote and the support address are left out. The version of the software is shown.
- A visit ends after 2 hours. An address (for IPv6 its /64 network) can start 30 visits an hour, counted in each API process on its own. Visits are not written to the account events.
- The address `guest@guest.invalid` is reserved: it cannot be invited, get a password or a reset link.
- Giving the guest account another role or workspace has no effect: a guest always gets this workspace with the lowest role.
- To stop it, turn the setting off: visits that are going on end with the restart. Without a restart, disable the Guest account on the People screen (it is there after the first visit), or suspend the workspace with `PATCH /v1/workspaces/guest-sample`.
- Until the first owner exists there is no guest visit, so the set-up page stays in place.

Do not put real data in `guest-sample`. The desktop app signs its owner in by itself, so it never shows this page.

## Choices to know about

- **The machine key** (`AP_API_KEY`) is the old shared key, kept for scripts, webhooks and the existing tests. With no `x-role` it acts as `client-staff`, the least powerful role (a review finding: no header never means the most powerful one); a caller that needs more sends `x-role: agency-owner` or another role. It can claim any role: treat it as an owner credential and keep it out of browsers. Leave it empty to switch it off.
- **Seats are checked on every request** from the database, so removing someone or suspending a workspace takes effect at once.
- **The login throttle is in memory.** The counts of wrong passwords (8 per email, 64 per address, in 15 minutes) and of reset requests (5 per email per hour) live in the API process. A restart sets them to zero, and with several API replicas each counts alone, so the real limit is the number times the replicas. Run one API instance (docs/deploy.md), or put a rate limit on `/v1/auth/*` in front of it. A counter shared through Postgres is a later step.
- **Accounts tables carry no tenant id** and no RLS: they belong to the installation and are reached only by the account service. The `tenants` table became the workspace table (status, contact email, `allow_prompts`).
- **No self-service sign-up.** Every account comes from setup, the CLI or an invitation.
- **No passkeys or SMS codes, no SSO (SAML/OIDC for a client's own identity provider), no account lockout beyond the throttle.** All are reasonable next steps for a client who asks.
