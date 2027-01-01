import type { DatabaseRoot } from '@ap/ports'

/** Tables of this package that carry tenant_id and get row-level security like the core tables. */
export const QUALITY_TENANT_TABLES = [
  'judges', 'judge_versions', 'judge_verdicts', 'judge_calibrations', 'human_labels',
  'prompt_proposals', 'alert_rules', 'alerts', 'schedules', 'schedule_fires', 'cost_budgets',
] as const

const q1 = `
create table judges (
  tenant_id text not null, id text not null, workflow text not null, node_id text not null, name text not null,
  model text not null, min_agreement double precision not null default 0.8, min_samples int not null default 5,
  current_version int not null default 1, active boolean not null default true, created_by text,
  created_at timestamptz not null default now(), primary key (tenant_id, id)
);
create table judge_versions (
  tenant_id text not null, judge_id text not null, version int not null, prompt text not null, created_by text,
  created_at timestamptz not null default now(), primary key (tenant_id, judge_id, version)
);
create table judge_verdicts (
  tenant_id text not null, judge_id text not null, version int not null, run_id text not null,
  verdict text not null, reason text, cost_usd double precision not null default 0, created_at timestamptz not null default now(),
  primary key (tenant_id, judge_id, version, run_id)
);
create table judge_calibrations (
  tenant_id text not null, id text not null, judge_id text not null, version int not null, samples int not null,
  agreement double precision, kappa double precision, confusion jsonb not null, warning boolean not null default false,
  disagreements jsonb not null default '[]', created_at timestamptz not null default now(), primary key (tenant_id, id)
);
create table human_labels (
  tenant_id text not null, run_id text not null, node_id text not null default '', label text not null,
  by text, note text, created_at timestamptz not null default now(), primary key (tenant_id, run_id, node_id)
);

create table prompt_proposals (
  tenant_id text not null, id text not null, workflow text not null, prompt_key text not null, bundle_id text,
  base_version_id text, base_text text not null, candidate_text text not null, rationale text,
  status text not null default 'pending', cases int not null default 0, baseline_score double precision,
  candidate_score double precision, score_diff double precision, details jsonb not null default '[]',
  created_version int, created_by text, decided_by text, created_at timestamptz not null default now(), decided_at timestamptz,
  primary key (tenant_id, id)
);

create table alert_rules (
  tenant_id text not null, id text not null, workflow text not null default '*', type text not null,
  params jsonb not null default '{}', channels jsonb not null default '[{"kind":"console"}]',
  auto_rollback boolean not null default false, enabled boolean not null default true, cooldown_minutes int not null default 60,
  created_by text, created_at timestamptz not null default now(), primary key (tenant_id, id)
);
create table alerts (
  tenant_id text not null, id text not null, rule_id text not null, type text not null, workflow text, alert_key text not null,
  message text not null, detail jsonb not null default '{}', delivery jsonb not null default '[]', rolled_back_to text,
  acknowledged boolean not null default false, fired_at timestamptz not null default now(), primary key (tenant_id, id)
);
create index alerts_rule on alerts (tenant_id, rule_id, alert_key, fired_at desc);

create table schedules (
  tenant_id text not null, id text not null, workflow text not null, name text not null, kind text not null,
  cron text, interval_seconds int, timezone text not null default 'UTC', input jsonb, customer text,
  missed_policy text not null default 'run_one', max_catch_up int not null default 10, paused boolean not null default false,
  anchor timestamptz not null default now(), next_run_at timestamptz, last_run_at timestamptz, created_by text,
  created_at timestamptz not null default now(), primary key (tenant_id, id)
);
create index schedules_due on schedules (paused, next_run_at);
create table schedule_fires (
  tenant_id text not null, id text not null, schedule_id text not null, scheduled_for timestamptz not null,
  status text not null, run_id text, deduped boolean not null default false, note text, at timestamptz not null default now(),
  primary key (tenant_id, id)
);
create index schedule_fires_by on schedule_fires (tenant_id, schedule_id, scheduled_for desc);

create table cost_budgets (
  tenant_id text not null, id text not null, scope text not null, scope_ref text not null default '', period text not null,
  max_cost_usd double precision not null, warn_percent int not null default 80, created_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
`

function rls(): string {
  const parts: string[] = []
  for (const t of QUALITY_TENANT_TABLES) {
    parts.push(`alter table ${t} enable row level security;`)
    parts.push(`drop policy if exists tenant_isolation on ${t}; create policy tenant_isolation on ${t} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));`)
    parts.push(`grant select, insert, update, delete on ${t} to ap_app;`)
  }
  return parts.join('\n')
}

/** Tables that came later bring their own row level security, because migration 2 has run already. */
const own = (table: string) => `
alter table ${table} enable row level security;
create policy tenant_isolation on ${table} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on ${table} to ap_app;`

const q4 = `
alter table judge_versions add column if not exists kind text not null default 'plain', add column if not exists checks jsonb,
  add column if not exists model text, add column if not exists asks jsonb, add column if not exists settings jsonb,
  add column if not exists examples jsonb, add column if not exists draft boolean not null default false,
  add column if not exists used_by text, add column if not exists used_at timestamptz;
alter table judge_verdicts add column if not exists confidence double precision, add column if not exists votes jsonb,
  add column if not exists decided_by jsonb, add column if not exists warnings jsonb, add column if not exists answers jsonb;
alter table judge_calibrations add column if not exists unsure int not null default 0, add column if not exists unread int not null default 0,
  add column if not exists coverage double precision, add column if not exists details jsonb;
alter table prompt_proposals add column if not exists comparison jsonb;

create table human_marks (
  tenant_id text not null, run_id text not null, node_id text not null default '', by text not null default '', label text not null,
  reasons jsonb not null default '[]', note text, created_at timestamptz not null default now(), primary key (tenant_id, run_id, node_id, by)
);
insert into human_marks (tenant_id, run_id, node_id, by, label, note, created_at) select tenant_id, run_id, node_id, coalesce(by, ''), label, note, created_at from human_labels;
${own('human_marks')}

create table judge_comparisons (
  tenant_id text not null, judge_id text not null, version int not null, run_a text not null, run_b text not null,
  result text not null, answers jsonb not null, length_a int not null, length_b int not null, warnings jsonb not null default '[]',
  cost_usd double precision not null default 0, created_at timestamptz not null default now(), primary key (tenant_id, judge_id, version, run_a, run_b)
);
${own('judge_comparisons')}
`

export const QUALITY_MIGRATIONS: { id: number; name: string; sql: () => string }[] = [
  { id: 1, name: 'quality tables', sql: () => q1 },
  { id: 2, name: 'quality row level security', sql: rls },
  { id: 3, name: 'alerts newest first', sql: () => 'create index if not exists alerts_recent on alerts (tenant_id, fired_at desc);' },
  { id: 4, name: 'judges for open texts, a mark for each person, comparisons', sql: () => q4 },
]

/** Own migration list so the core one stays untouched. Run after the core `migrate`. */
export async function migrateQuality(root: DatabaseRoot): Promise<number[]> {
  await root.exec(`create table if not exists quality_migrations (id int primary key, name text not null, at timestamptz not null default now())`)
  const done = new Set((await root.query<{ id: number }>('select id from quality_migrations')).map((r) => r.id))
  const applied: number[] = []
  for (const m of QUALITY_MIGRATIONS) {
    if (done.has(m.id)) continue
    await root.transaction(async (tx) => {
      await tx.exec(m.sql())
      await tx.query('insert into quality_migrations (id, name) values ($1, $2)', [m.id, m.name])
    })
    applied.push(m.id)
  }
  return applied
}
