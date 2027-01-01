import type { ServiceMigration } from '../assistants/migrations.ts'

/** Keys that let another product call the routes under /v1/x. Ids 325 and 326 are kept for this list. */
export const KEY_MIGRATIONS: ServiceMigration[] = [
  {
    id: 325,
    name: 'api keys for other products',
    tables: ['api_keys'],
    // `hash` is the SHA-256 of the whole key; `start` is the part a person may see again to tell keys apart
    sql: `
create table api_keys (
  id text primary key, tenant_id text not null, name text not null, hash text not null, start text not null,
  scopes jsonb not null default '[]', customer text, view text not null default 'customer' check (view in ('customer', 'admin')),
  assistants jsonb, bases jsonb, turns_per_day int check (turns_per_day is null or turns_per_day >= 0),
  created_by text not null, created_at timestamptz not null default now(),
  last_used_at timestamptz, expires_at timestamptz, revoked_at timestamptz
);
create index api_keys_tenant on api_keys (tenant_id, created_at);
`,
  },
  {
    id: 326,
    name: 'api keys: turns counted per day',
    tables: ['api_key_days'],
    // one row per key and day (the day in UTC); the count goes up while it is under the key's limit
    sql: `
create table api_key_days (
  tenant_id text not null, key_id text not null references api_keys (id) on delete cascade, day date not null,
  turns int not null default 0,
  primary key (tenant_id, key_id, day)
);
`,
  },
]
