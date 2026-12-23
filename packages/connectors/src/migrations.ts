import type { DatabaseRoot } from '@ap/ports'

/**
 * Tables owned by the connectors. They have their own migration ids (300 and up) in the shared `schema_migrations`
 * table, so they never collide with the core migrations. Same row-level security rule as every other table.
 */
export interface ExtraMigration {
  id: number
  name: string
  tables: string[]
  sql: string
}

export const CONNECTOR_MIGRATIONS: ExtraMigration[] = [
  {
    id: 300,
    name: 'connector state and review delivery',
    tables: ['connector_state', 'review_routes', 'review_deliveries'],
    sql: `
create table connector_state (
  tenant_id text not null, key text not null, value text not null, updated_at timestamptz not null default now(),
  primary key (tenant_id, key)
);
create table review_routes (
  tenant_id text not null, name text not null, workflow text, node_id text,
  steps jsonb not null, allowed_users jsonb, enabled boolean not null default true,
  primary key (tenant_id, name)
);
create table review_deliveries (
  tenant_id text not null, review_id text not null, step int not null, kind text not null, channel text not null,
  recipient text not null, external_id text, status text not null, error text, state jsonb not null default '{}',
  sent_at timestamptz not null default now(),
  primary key (tenant_id, review_id, step)
);
create index review_deliveries_recipient on review_deliveries (channel, recipient, sent_at);
`,
  },
]

export function rlsFor(tables: string[]): string {
  return tables
    .map(
      (t) => `alter table ${t} enable row level security;
drop policy if exists tenant_isolation on ${t}; create policy tenant_isolation on ${t} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on ${t} to ap_app;`,
    )
    .join('\n')
}

/** Applies the given extra migrations once each. Call after the core `migrate`. */
export async function applyExtraMigrations(root: DatabaseRoot, migrations: ExtraMigration[]): Promise<number[]> {
  await root.exec(`create table if not exists schema_migrations (id int primary key, name text not null, at timestamptz not null default now())`)
  const done = new Set((await root.query<{ id: number }>('select id from schema_migrations')).map((r) => r.id))
  const applied: number[] = []
  for (const m of migrations) {
    if (done.has(m.id)) continue
    await root.transaction(async (tx) => {
      await tx.exec(m.sql)
      await tx.exec(rlsFor(m.tables))
      await tx.query('insert into schema_migrations (id, name) values ($1, $2)', [m.id, m.name])
    })
    applied.push(m.id)
  }
  return applied
}

export const applyConnectorMigrations = (root: DatabaseRoot) => applyExtraMigrations(root, CONNECTOR_MIGRATIONS)
