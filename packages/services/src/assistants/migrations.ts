/** The shape of a migration outside the core list (the same as `ExtraMigration` of the connectors package). */
export interface ServiceMigration {
  id: number
  name: string
  /** Tables that get row level security for `tenant_id`. */
  tables: string[]
  sql: string
}

/**
 * Assistants, conversations and their turns. Ids 320 to 323 are kept for this list.
 *
 * A turn number is used once in a conversation, and a run has one turn of the assistant and at most one of a person:
 * the two unique keys are what makes a repeated call or two calls at the same moment harmless.
 */
export const ASSISTANT_MIGRATIONS: ServiceMigration[] = [
  {
    id: 320,
    name: 'chat assistants',
    tables: ['assistants'],
    sql: `
create table assistants (
  tenant_id text not null, name text not null, title text not null, settings jsonb not null default '{}',
  workflow text not null, revision int not null default 1, created_by text,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (tenant_id, name)
);
`,
  },
  {
    id: 321,
    name: 'conversations with an assistant',
    tables: ['conversations'],
    sql: `
create table conversations (
  tenant_id text not null, id text not null, assistant text not null, customer text,
  status text not null default 'open', started_by text not null default '',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
create index conversations_assistant on conversations (tenant_id, assistant, updated_at desc);
`,
  },
  {
    id: 322,
    name: 'turns of a conversation',
    tables: ['conversation_turns'],
    sql: `
create table conversation_turns (
  tenant_id text not null, id text not null, conversation text not null, n int not null,
  role text not null, text text not null default '', status text not null default 'done',
  run_id text, reply jsonb, cost jsonb, by text, handover text, error text,
  created_at timestamptz not null default now(),
  primary key (tenant_id, id)
);
create unique index conversation_turns_n on conversation_turns (tenant_id, conversation, n);
create unique index conversation_turns_run on conversation_turns (tenant_id, run_id, role) where run_id is not null;
create index conversation_turns_unsettled on conversation_turns (tenant_id, conversation) where status = 'pending' or handover = 'open';
`,
  },
]
