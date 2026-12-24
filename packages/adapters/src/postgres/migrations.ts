import type { DatabaseRoot } from '@ap/ports'
import { ACCOUNT_MIGRATIONS } from './migrations-accounts.ts'

/** Tables that carry tenant_id and got row-level security in migration 2. A later table gets it from `isolated` in its own migration. */
const FIRST_TENANT_TABLES = [
  'runs', 'events', 'node_runs', 'checkpoints', 'checkpoint_writes', 'reviews', 'feedback',
  'prompts', 'prompt_versions', 'prompt_labels', 'prompt_layers', 'memories', 'connections',
  'bundles', 'bundle_labels', 'label_history', 'test_cases', 'test_results', 'budgets', 'usage_daily',
  'rollups_hourly', 'policies', 'queue_messages', 'models', 'documents', 'audit_log', 'ingress_sources',
] as const
/** Tables that carry tenant_id and get row-level security. */
export const TENANT_TABLES = [...FIRST_TENANT_TABLES, 'run_waits', 'review_votes', 'run_messages'] as const

const isolated = (table: string) => `
alter table ${table} enable row level security;
drop policy if exists tenant_isolation on ${table}; create policy tenant_isolation on ${table} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on ${table} to ap_app;
`

const m1 = `
create table tenants (id text primary key, name text not null, created_at timestamptz not null default now());

create table runs (
  id text primary key, tenant_id text not null, workflow text not null, bundle_id text,
  status text not null, mode text not null default 'live', trigger_kind text, dedupe_key text,
  customer text, input jsonb, output jsonb, error text, parent_run_id text,
  cost_usd double precision not null default 0, tokens int not null default 0, steps int not null default 0,
  meta jsonb not null default '{}', created_at timestamptz not null default now(), started_at timestamptz, finished_at timestamptz
);
create unique index runs_dedupe on runs (tenant_id, workflow, dedupe_key) where dedupe_key is not null;
create index runs_list on runs (tenant_id, workflow, created_at desc);

create table events (
  id serial primary key, tenant_id text not null, run_id text not null, seq int not null,
  type text not null, node_id text, ts timestamptz not null, data jsonb not null default '{}', event_key text
);
create unique index events_seq on events (run_id, seq);
create unique index events_key on events (run_id, event_key) where event_key is not null;
create index events_type on events (tenant_id, type, ts);

create table node_runs (
  id text primary key, tenant_id text not null, run_id text not null, node_id text not null, visit int not null,
  attempt int not null default 1, status text not null, input jsonb, output jsonb, error text, port text,
  started_at timestamptz, finished_at timestamptz, ms int, model text, prompt_versions jsonb,
  tokens_in int not null default 0, tokens_out int not null default 0, cost_usd double precision not null default 0
);
create unique index node_runs_visit on node_runs (run_id, node_id, visit);

create table checkpoints (
  tenant_id text not null, thread_id text not null, ns text not null default '', checkpoint_id text not null,
  parent_id text, type text, checkpoint text not null, metadata text not null,
  primary key (thread_id, ns, checkpoint_id)
);
create table checkpoint_writes (
  tenant_id text not null, thread_id text not null, ns text not null default '', checkpoint_id text not null,
  task_id text not null, idx int not null, channel text not null, type text, value text,
  primary key (thread_id, ns, checkpoint_id, task_id, idx)
);

create table reviews (
  id text primary key, tenant_id text not null, run_id text not null, node_id text not null, workflow text,
  status text not null, question text, data jsonb, options jsonb, answer jsonb, answered_by text,
  asked_at timestamptz not null default now(), answered_at timestamptz
);
create index reviews_open on reviews (tenant_id, status);
create table feedback (
  id text primary key, tenant_id text not null, review_id text not null, run_id text not null, node_id text not null,
  before jsonb, after jsonb, used_later int not null default 0, created_at timestamptz not null default now()
);

create table prompts (tenant_id text not null, key text not null, description text, primary key (tenant_id, key));
create table prompt_versions (
  id text primary key, tenant_id text not null, key text not null, version int not null, text text not null,
  note text, created_by text, created_at timestamptz not null default now(), unique (tenant_id, key, version)
);
create table prompt_labels (
  tenant_id text not null, key text not null, label text not null, version_id text not null,
  primary key (tenant_id, key, label)
);
create table prompt_layers (
  id text primary key, tenant_id text not null, key text not null, customer text not null, text text not null,
  active boolean not null default true, created_by text, created_at timestamptz not null default now()
);

create table memories (
  id text primary key, tenant_id text not null, scope text not null, scope_ref text, text text not null,
  status text not null default 'proposed', proposed_by text, approved_by text, source_run_id text,
  uses int not null default 0, valid_from timestamptz not null default now(), valid_to timestamptz,
  created_at timestamptz not null default now()
);

create table connections (
  tenant_id text not null, name text not null, env text not null default 'live', kind text not null,
  settings jsonb not null default '{}', read_only boolean not null default true, secret_ref text,
  rate_limit_per_min int, staging_target text, primary key (tenant_id, name, env)
);

create table bundles (
  id text primary key, tenant_id text not null, workflow text not null, ir jsonb not null, code_ref text,
  tuning jsonb not null, test_score double precision, created_by text, created_at timestamptz not null default now()
);
create table bundle_labels (
  tenant_id text not null, workflow text not null, label text not null, bundle_id text not null,
  split_percent int not null default 100, primary key (tenant_id, workflow, label)
);
create table label_history (
  id serial primary key, tenant_id text not null, workflow text not null, label text not null,
  bundle_id text, previous_bundle_id text, by text, at timestamptz not null default now()
);

create table test_cases (
  id text primary key, tenant_id text not null, workflow text not null, name text not null,
  source_run_id text, input jsonb not null, expected jsonb not null, tags jsonb not null default '[]',
  created_at timestamptz not null default now()
);
create table test_results (
  id text primary key, tenant_id text not null, case_id text not null, bundle_id text not null, run_id text,
  score double precision not null, details jsonb, created_at timestamptz not null default now()
);

create table budgets (
  tenant_id text not null, scope text not null, scope_ref text not null default '',
  max_cost_usd double precision, max_tokens int, max_steps int, max_seconds int,
  primary key (tenant_id, scope, scope_ref)
);
create table usage_daily (
  tenant_id text not null, day date not null, cost_usd double precision not null default 0,
  tokens int not null default 0, runs int not null default 0, primary key (tenant_id, day)
);

create table rollups_hourly (
  tenant_id text not null, workflow text not null, bundle_id text not null default '', node_id text not null,
  hour timestamptz not null, runs int not null default 0, ok int not null default 0, failed int not null default 0,
  retries int not null default 0, ms_total double precision not null default 0, cost_usd double precision not null default 0,
  tokens int not null default 0, primary key (tenant_id, workflow, bundle_id, node_id, hour)
);

create table policies (
  tenant_id text not null, id text not null, workflow text not null default '*', rule jsonb not null, primary key (tenant_id, id)
);

create table queue_messages (
  id text primary key, tenant_id text not null, queue text not null, payload jsonb not null,
  status text not null default 'ready', run_at timestamptz not null default now(), attempts int not null default 0,
  max_attempts int not null default 3, dedupe_key text, locked_by text, locked_at timestamptz, error text,
  created_at timestamptz not null default now()
);
create unique index queue_dedupe on queue_messages (tenant_id, queue, dedupe_key) where dedupe_key is not null;
create index queue_ready on queue_messages (queue, status, run_at);

create table models (
  tenant_id text not null, name text not null, provider text not null, input_per_mtok double precision not null default 0,
  output_per_mtok double precision not null default 0, enabled boolean not null default true, fallback text,
  primary key (tenant_id, name)
);
create table documents (
  tenant_id text not null, key text not null, run_id text, filename text, content_type text, size int,
  created_at timestamptz not null default now(), primary key (tenant_id, key)
);
create table audit_log (
  id serial primary key, tenant_id text not null, actor text not null, action text not null, target text,
  detail jsonb not null default '{}', at timestamptz not null default now()
);
create table ingress_sources (
  tenant_id text not null, name text not null, kind text not null, workflow text not null,
  settings jsonb not null default '{}', enabled boolean not null default true, primary key (tenant_id, name)
);
`

function rlsSql(): string {
  const parts = [
    `do $$ begin if not exists (select 1 from pg_roles where rolname = 'ap_app') then create role ap_app nologin; end if; end $$;`,
    `grant ap_app to current_user;`,
    `grant usage on schema public to ap_app;`,
    `grant select on tenants to ap_app;`,
  ]
  for (const t of FIRST_TENANT_TABLES) {
    parts.push(`alter table ${t} enable row level security;`)
    parts.push(
      `drop policy if exists tenant_isolation on ${t}; create policy tenant_isolation on ${t} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));`,
    )
    parts.push(`grant select, insert, update, delete on ${t} to ap_app;`)
  }
  parts.push(`grant usage, select on all sequences in schema public to ap_app;`)
  return parts.join('\n')
}

const m3 = `
alter table label_history add column kind text not null default 'set';
create index documents_run on documents (tenant_id, run_id);
create index node_runs_run on node_runs (run_id);
`

const m4 = `
alter table models add column if not exists capabilities jsonb not null default '[]'::jsonb;
alter table models add column if not exists context_window int;
`

const m5 = `
create table if not exists mcp_sources (
  id text primary key,
  tenant_id text not null,
  name text not null,
  transport_type text not null,
  url text,
  command text,
  args jsonb not null default '[]'::jsonb,
  allow_tools jsonb not null default '[]'::jsonb,
  secret_ref text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists mcp_sources_tenant_name on mcp_sources (tenant_id, name);
alter table mcp_sources enable row level security;
drop policy if exists tenant_isolation on mcp_sources; create policy tenant_isolation on mcp_sources using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on mcp_sources to ap_app;
`

const m6 = `
alter table mcp_sources add column if not exists kind text;
`

/** How a workflow's test cases are compared, field by field. No row means every field must be exactly equal. */
const m8 = `
create table if not exists test_rules (
  tenant_id text not null, workflow text not null, rules jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(), primary key (tenant_id, workflow)
);
alter table test_rules enable row level security;
drop policy if exists tenant_isolation on test_rules; create policy tenant_isolation on test_rules using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on test_rules to ap_app;
`

/** What a proposed memory was learned from (ids of corrections and fail labels, never their content), so it is not proposed twice. */
const m9 = `
alter table memories add column if not exists evidence jsonb;
`

/**
 * What has been applied of each workspace's own tables (see ClientTableService): one row per change, with the exact SQL
 * and the declaration as it was afterwards. The tables themselves are not in the core migrations. Only the database
 * owner writes here. `definition` is json, not jsonb, to keep the columns in the order they were declared.
 */
const m10 = `
create table if not exists client_table_changes (
  id serial primary key, tenant_id text not null, folder text not null, table_name text not null, physical_name text not null,
  definition json not null, statements jsonb not null, applied_by text, applied_at timestamptz not null default now()
);
create index if not exists client_table_changes_table on client_table_changes (tenant_id, table_name, id);
alter table client_table_changes enable row level security;
drop policy if exists tenant_isolation on client_table_changes; create policy tenant_isolation on client_table_changes using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select on client_table_changes to ap_app;
`

/**
 * Telling reviewers that a run waits (docs/review.md). One settings row per workspace, and one row per review and
 * recipient, claimed before anything is sent, so each is told once. The Slack webhook address is never stored here,
 * only where to read it from.
 */
const m15 = `
create table if not exists review_notice_settings (
  tenant_id text primary key, enabled boolean not null default false, enabled_at timestamptz,
  emails jsonb not null default '[]'::jsonb, slack_ref text, updated_at timestamptz not null default now()
);
create table if not exists review_notices (
  tenant_id text not null, review_id text not null, channel text not null, recipient text not null,
  status text not null, attempts int not null default 1, error text, updated_at timestamptz not null default now(),
  primary key (tenant_id, review_id, channel, recipient)
);
alter table review_notice_settings enable row level security;
alter table review_notices enable row level security;
drop policy if exists tenant_isolation on review_notice_settings; create policy tenant_isolation on review_notice_settings using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
drop policy if exists tenant_isolation on review_notices; create policy tenant_isolation on review_notices using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on review_notice_settings to ap_app;
grant select, insert, update, delete on review_notices to ap_app;
`

/**
 * How long each workspace keeps run data (docs/accounts.md). No row means nothing is removed on a schedule:
 * removing is for good, so an owner has to ask for it.
 */
const m16 = `
create table if not exists retention_settings (
  tenant_id text primary key, enabled boolean not null default false, full_days int not null, kept_days int not null,
  updated_by text, updated_at timestamptz not null default now(), last_run_at timestamptz
);
alter table retention_settings enable row level security;
drop policy if exists tenant_isolation on retention_settings; create policy tenant_isolation on retention_settings using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on retention_settings to ap_app;
`

/** The part of a box's input tokens the provider read from, and wrote to, its prompt cache. Both are in tokens_in. */
const m17 = `
alter table node_runs add column if not exists tokens_cached int not null default 0;
alter table node_runs add column if not exists tokens_cache_write int not null default 0;
`

/** The custom code of a deployment. Empty on deployments made before, which hold only the path in code_ref. */
const m18 = `
alter table bundles add column if not exists code jsonb;
alter table bundles add column if not exists code_hash text;
`

/** A webhook sender's own token for one source. Only its hash is kept. */
const m20 = `
alter table ingress_sources add column if not exists token_hash text;
`

/** The corrections and reviews of a run are looked up by the run. */
const m25 = `
create index if not exists feedback_run on feedback (tenant_id, run_id);
create index if not exists reviews_run on reviews (tenant_id, run_id);
`

/** Draft, staging and console test runs were stored as live ones. They are test runs: they stay, and stop counting. */
const m26 = `
update runs set mode = 'test' where mode = 'live' and (meta->>'label' in ('draft', 'staging') or dedupe_key like 'api:console-test-%');
`

/** Signs of life of the timers, workers and backups, and the problems the operator has been told about. Not workspace data. */
const m38 = `
create table if not exists heartbeats (
  name text not null, instance text not null, at timestamptz not null default now(),
  detail jsonb not null default '{}', primary key (name, instance)
);
create table if not exists operator_alerts (
  key text primary key, message text not null,
  since timestamptz not null default now(), last_sent_at timestamptz not null default now()
);
`

/** The operator checks and the metrics read recent model calls and finished runs by time, across workspaces. */
const m39 = `
create index if not exists events_model_calls on events (ts) where type = 'call.model';
create index if not exists runs_finished on runs (finished_at) where finished_at is not null;
`

/** Answering a review without signing in: by an email link, or by Slack buttons. Both are off until an owner turns them on. */
const m40 = `
alter table review_notice_settings add column if not exists answer_links boolean not null default false;
alter table review_notice_settings add column if not exists link_hours int not null default 72;
alter table review_notice_settings add column if not exists slack_buttons jsonb;
`

/** Seals a known word with the key for hidden run values, so another key is noticed at the start. */
const m49 = `
create table if not exists execution_key_check (id int primary key check (id = 1), value text not null);
`

/** Indexes for the lists, the costs and the queue, so none of them reads all of history. Reviews and feedback by run are in 25. */
const m42 = `
create index if not exists runs_recent on runs (tenant_id, created_at desc);
create index if not exists runs_status on runs (tenant_id, status, created_at desc);
create index if not exists runs_parent on runs (parent_run_id) where parent_run_id is not null;
create index if not exists runs_bundle on runs (tenant_id, bundle_id, created_at desc) where bundle_id is not null;
create index if not exists runs_ended on runs (tenant_id, finished_at);
create index if not exists reviews_answered on reviews (tenant_id, answered_at desc nulls last) where status = 'answered';
create index if not exists feedback_review on feedback (review_id);
create index if not exists node_runs_box on node_runs (tenant_id, node_id, started_at desc nulls last);
create index if not exists events_node on events (run_id, node_id);
create index if not exists test_cases_source on test_cases (tenant_id, source_run_id);
create index if not exists test_results_case on test_results (case_id, created_at desc);
create index if not exists test_results_bundle on test_results (bundle_id, case_id, created_at desc);
create index if not exists audit_log_recent on audit_log (tenant_id, id desc);
create index if not exists queue_waiting on queue_messages (queue, tenant_id, run_at, created_at) where status = 'ready';
create index if not exists queue_served on queue_messages (queue, tenant_id, locked_at desc);
create index if not exists queue_run on queue_messages ((payload->>'runId')) where status <> 'done';
`

/**
 * The customers of a client: who they are, how a message is recognised as theirs, their values for prompts and their own
 * workflows. Named apart from `customers`, which an ERP of a client may well have.
 */
const m51 = `
create table if not exists client_customers (
  tenant_id text not null, id text not null, name text not null, active boolean not null default true,
  vars jsonb not null default '{}', match jsonb not null default '[]', workflows jsonb not null default '{}',
  note text, created_by text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
alter table client_customers enable row level security;
drop policy if exists tenant_isolation on client_customers;
create policy tenant_isolation on client_customers using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update, delete on client_customers to ap_app;
`

/**
 * The prompt text of a customer gets versions. `active` stays the mark of the live one, so a version before this one goes on
 * reading and writing these rows. Ids and texts are untouched: runs name the ids they used. Of several live texts for one
 * customer (an earlier version could leave two) only the newest stays live.
 */
const m52 = `
alter table prompt_layers add column if not exists version int;
alter table prompt_layers add column if not exists mode text not null default 'add';
alter table prompt_layers add column if not exists note text;
alter table prompt_layers add column if not exists draft boolean not null default false;
update prompt_layers l set version = n.version from (
  select p.id, (coalesce((select max(q.version) from prompt_layers q where q.tenant_id = p.tenant_id and q.key = p.key and q.customer = p.customer), 0)
    + row_number() over (partition by p.tenant_id, p.key, p.customer order by p.created_at, p.id))::int as version
  from prompt_layers p where p.version is null) n where n.id = l.id;
update prompt_layers l set active = false where l.active and exists (
  select 1 from prompt_layers n where n.tenant_id = l.tenant_id and n.key = l.key and n.customer = l.customer and n.active and n.version > l.version);
create unique index if not exists prompt_layers_version on prompt_layers (tenant_id, key, customer, version);
create unique index if not exists prompt_layers_live on prompt_layers (tenant_id, key, customer) where active;
create unique index if not exists prompt_layers_draft on prompt_layers (tenant_id, key, customer) where draft;
`

/**
 * What a run was asked to start (the workflow and the message it came from), kept apart from the workflow it runs: the same
 * message starts one run, also when the customer's own workflow changed between two deliveries. And what the run holds of its
 * customer from its first start on (name, values, versions of the texts), so a change does not reach a run half way.
 */
// false for every text that is there already, and for one an earlier version of the app writes: it goes on as it did
const m54 = `
alter table prompt_versions add column if not exists needs_values boolean not null default false;
alter table prompt_layers add column if not exists needs_values boolean not null default false;
`
const m53 = `
alter table runs add column if not exists source_workflow text;
alter table runs add column if not exists source_key text;
alter table runs add column if not exists customer_pin jsonb;
alter table runs add column if not exists private_customer text;
create unique index if not exists runs_source on runs (tenant_id, source_workflow, source_key) where source_key is not null;
create index if not exists runs_customer on runs (tenant_id, customer, created_at desc) where customer is not null;
`

/**
 * What a paused run waits for, one row per box visit: a person, a time, a message or another run. A wait ends once, by
 * the update that finds it `open` (packages/ports/src/waits.ts). `waiting_on` names the wait the run is paused at now.
 * `caller_run_id` and `caller_wait_id`: the run, and its wait, that started this one as a part of itself.
 */
const m57 = `
create table if not exists run_waits (
  tenant_id text not null, id text not null, run_id text not null, node_id text not null, visit int not null,
  kind text not null, due_at timestamptz, state text not null default 'open',
  result jsonb, private_result text, created_at timestamptz not null default now(), ended_at timestamptz,
  primary key (tenant_id, id)
);
create index if not exists run_waits_due on run_waits (tenant_id, due_at) where state = 'open' and due_at is not null;
create index if not exists run_waits_run on run_waits (tenant_id, run_id);
${isolated('run_waits')}
alter table runs add column if not exists waiting_on text;
alter table runs add column if not exists caller_run_id text;
alter table runs add column if not exists caller_wait_id text;
create index if not exists runs_caller on runs (tenant_id, caller_run_id) where caller_run_id is not null;
`

/**
 * What a person approved: `approved_print` is a keyed fingerprint of the exact data the review gave out and `item_place`
 * the item of a for-each it was asked for, so an approval counts for that one thing. The rest is for reviews with a
 * deadline (`due_at`), a reminder, somebody who is asked as well when time runs out, and more than one approver.
 */
const m58 = `
alter table reviews add column if not exists approved_print text;
alter table reviews add column if not exists item_place text;
alter table reviews add column if not exists due_at timestamptz;
alter table reviews add column if not exists remind_at timestamptz;
alter table reviews add column if not exists reminded_at timestamptz;
alter table reviews add column if not exists escalate_to text;
alter table reviews add column if not exists escalated_at timestamptz;
alter table reviews add column if not exists need int not null default 1;
create table if not exists review_votes (
  tenant_id text not null, review_id text not null, voter text not null, decision text not null,
  comment text, private_comment text, via text, created_at timestamptz not null default now(),
  primary key (tenant_id, review_id, voter)
);
${isolated('review_votes')}
create index if not exists reviews_remind on reviews (tenant_id, remind_at) where status = 'asked' and remind_at is not null;
`

/**
 * The emails of a run that waits for a reply: the one it sent (`out`) and what came back (`in`). `message_key` is the
 * direction with the message's own id, so the same mail delivered again finds its row. `about` is the sent message an
 * incoming one answers, and `for_message` the one a wait is for. `intake` is kept only while a reply still has to
 * start a run of its own; `started_run_id` is that run.
 */
const m59 = `
create table if not exists run_messages (
  tenant_id text not null, message_key text not null, run_id text not null, node_id text, visit int, wait_id text,
  direction text not null, outcome text not null, about text, thread_key text,
  payload jsonb, private_payload text, intake jsonb, started_run_id text, created_at timestamptz not null default now(),
  primary key (tenant_id, message_key)
);
create index if not exists run_messages_run on run_messages (tenant_id, run_id);
create index if not exists run_messages_started on run_messages (tenant_id, started_run_id) where started_run_id is not null;
create index if not exists run_messages_thread on run_messages (tenant_id, thread_key) where direction = 'out' and thread_key is not null;
create index if not exists run_messages_intake on run_messages (tenant_id, created_at) where intake is not null;
${isolated('run_messages')}
alter table run_waits add column if not exists for_message text;
`

export const MIGRATIONS: { id: number; name: string; sql: () => string }[] = [
  { id: 1, name: 'core tables', sql: () => m1 },
  { id: 2, name: 'row level security', sql: rlsSql },
  { id: 3, name: 'label history kind, document and node run indexes', sql: () => m3 },
  { id: 4, name: 'model capabilities and context window', sql: () => m4 },
  { id: 5, name: 'per-tenant mcp sources with row level security', sql: () => m5 },
  { id: 6, name: 'mcp_sources kind column', sql: () => m6 },
  { id: 7, name: 'tenant recording policy and active run state', sql: () => `
create table if not exists recording_policies (tenant_id text primary key, policy jsonb not null);
alter table recording_policies enable row level security;
drop policy if exists tenant_isolation on recording_policies;
create policy tenant_isolation on recording_policies using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true));
grant select, insert, update on recording_policies to ap_app;
alter table runs add column if not exists active_state text;
alter table runs add column private_input text, add column private_output text;
alter table events add column private_data text;
alter table test_cases add column private_expected text;
alter table reviews add column if not exists pending_answer text;
alter table reviews add column if not exists private_data text;
alter table node_runs add column if not exists private_input text, add column if not exists private_output text;
` },
  { id: 8, name: 'field rules of test sets', sql: () => m8 },
  { id: 9, name: 'what a memory was learned from', sql: () => m9 },
  { id: 10, name: 'changes applied to client data tables', sql: () => m10 },
  { id: 15, name: 'telling reviewers that a run waits', sql: () => m15 },
  { id: 16, name: 'how long run data is kept', sql: () => m16 },
  { id: 17, name: 'cached input tokens of a box', sql: () => m17 },
  { id: 18, name: 'custom code inside a deployment', sql: () => m18 },
  { id: 20, name: 'per-source webhook tokens', sql: () => m20 },
  { id: 25, name: 'corrections and reviews by run', sql: () => m25 },
  { id: 26, name: 'test runs are not live runs', sql: () => m26 },
  { id: 38, name: 'heartbeats and operator alerts', sql: () => m38 },
  { id: 39, name: 'indexes for operator checks and metrics', sql: () => m39 },
  { id: 40, name: 'answering reviews from email and Slack', sql: () => m40 },
  { id: 42, name: 'indexes for lists, costs and the queue', sql: () => m42 },
  { id: 47, name: 'telling a repeated review answer from another one', sql: () => 'alter table reviews add column if not exists answer_check text;' },
  { id: 49, name: 'a check value for the execution key', sql: () => m49 },
  { id: 51, name: 'customers of a client', sql: () => m51 },
  { id: 52, name: 'versions of customer prompt texts', sql: () => m52 },
  { id: 53, name: 'the message and the customer a run belongs to', sql: () => m53 },
  { id: 54, name: 'prompt texts that need every customer value', sql: () => m54 },
  { id: 57, name: 'what a paused run waits for', sql: () => m57 },
  { id: 58, name: 'an approval belongs to one thing, and reviews with a deadline or two approvers', sql: () => m58 },
  { id: 59, name: 'the reply a run waits for', sql: () => m59 },
]

/** Core migrations and account migrations, in id order. */
export const allMigrations = () => [...MIGRATIONS, ...ACCOUNT_MIGRATIONS].sort((a, b) => a.id - b.id)

export async function migrate(root: DatabaseRoot): Promise<number[]> {
  await root.exec(`create table if not exists schema_migrations (id int primary key, name text not null, at timestamptz not null default now())`)
  const done = new Set((await root.query<{ id: number }>('select id from schema_migrations')).map((r) => r.id))
  const applied: number[] = []
  for (const m of allMigrations()) {
    if (done.has(m.id)) continue
    await root.transaction(async (tx) => {
      await tx.exec(m.sql())
      await tx.query('insert into schema_migrations (id, name) values ($1, $2)', [m.id, m.name])
    })
    applied.push(m.id)
  }
  return applied
}
