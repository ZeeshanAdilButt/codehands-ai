/**
 * Account tables. Their ids start at 100 so they never collide with the core migrations (1, 2, 3, ...)
 * that other branches add. `migrate()` applies both lists in id order.
 *
 * Users, sessions and the rest are global to the installation (one agency per installation), so they carry no
 * tenant_id and have no row-level security. They are reached only through the account service on the root handle.
 * A workspace is a tenant: the `tenants` table gains the fields the client view needs.
 */
const m100 = `
alter table tenants add column status text not null default 'active';
alter table tenants add column contact_email text;
alter table tenants add column allow_prompts boolean not null default false;

create table users (
  id text primary key, email text not null, name text not null default '', password_hash text,
  status text not null default 'active', created_at timestamptz not null default now(), last_login_at timestamptz
);
create unique index users_email on users (lower(email));

create table memberships (
  id text primary key, user_id text not null references users(id) on delete cascade, role text not null,
  tenant_id text references tenants(id), created_at timestamptz not null default now(),
  check ((role like 'agency-%' and tenant_id is null) or (role like 'client-%' and tenant_id is not null))
);
create unique index memberships_scope on memberships (user_id, coalesce(tenant_id, ''));

create table sessions (
  id text primary key, token_hash text not null unique, user_id text not null references users(id) on delete cascade,
  created_at timestamptz not null default now(), last_used_at timestamptz not null default now(),
  expires_at timestamptz not null, absolute_expires_at timestamptz not null, ip text, user_agent text
);
create index sessions_user on sessions (user_id);

create table invitations (
  id text primary key, token_hash text not null unique, email text not null, role text not null,
  tenant_id text references tenants(id), invited_by text, created_at timestamptz not null default now(),
  expires_at timestamptz not null, accepted_at timestamptz, revoked_at timestamptz
);

create table password_resets (
  id text primary key, token_hash text not null unique, user_id text not null references users(id) on delete cascade,
  created_at timestamptz not null default now(), expires_at timestamptz not null, used_at timestamptz
);

create table oauth_states (
  state_hash text primary key, provider text not null, code_verifier text not null, redirect text,
  invitation_hash text, created_at timestamptz not null default now(), expires_at timestamptz not null
);
create table oauth_identities (
  provider text not null, subject text not null, user_id text not null references users(id) on delete cascade,
  email text, created_at timestamptz not null default now(), primary key (provider, subject)
);

create table mail_outbox (
  id text primary key, to_email text not null, subject text not null, body text, link text, kind text not null,
  status text not null, error text, created_at timestamptz not null default now()
);
create table account_events (
  id serial primary key, at timestamptz not null default now(), actor text not null, action text not null,
  target text, detail jsonb not null default '{}', ip text
);
`

/**
 * Row-level security on the two account tables that carry a tenant id (review finding: every tenant table is covered).
 * The account service reads them as the table owner, across workspaces; a tenant-scoped connection sees only its own rows.
 */
const m101 = `
alter table memberships enable row level security;
drop policy if exists tenant_isolation on memberships; create policy tenant_isolation on memberships using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select on memberships to ap_app;
alter table invitations enable row level security;
drop policy if exists tenant_isolation on invitations; create policy tenant_isolation on invitations using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select on invitations to ap_app;
`

/**
 * Two-step sign-in. Installation tables like the ones above: no tenant_id, no grant to ap_app.
 * A person is enrolled when `secret_sealed` is set. A challenge is a sign-in that waits for the second step.
 */
const m103 = `
create table user_two_factor (
  user_id text primary key references users(id) on delete cascade,
  secret_sealed text, pending_sealed text, pending_expires_at timestamptz, enabled_at timestamptz,
  last_step int, fail_count int not null default 0, fail_since timestamptz
);
create table two_factor_recovery_codes (
  user_id text not null references users(id) on delete cascade, code_hash text not null,
  created_at timestamptz not null default now(), used_at timestamptz, primary key (user_id, code_hash)
);
create table sign_in_challenges (
  token_hash text primary key, user_id text not null references users(id) on delete cascade,
  mode text not null, method text not null, redirect text, ip text,
  attempts int not null default 0, expires_at timestamptz not null
);
create table account_settings (key text primary key, value text not null);
`

export const ACCOUNT_MIGRATIONS: { id: number; name: string; sql: () => string }[] = [
  { id: 100, name: 'accounts and workspaces', sql: () => m100 },
  { id: 101, name: 'row level security on memberships and invitations', sql: () => m101 },
  // 102 is left out: an early preview of another change used it on some test databases, which would then skip this one
  { id: 103, name: 'two-factor sign-in', sql: () => m103 },
]
