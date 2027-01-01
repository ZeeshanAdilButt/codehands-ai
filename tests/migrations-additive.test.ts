import { describe, it, expect } from 'vitest'
import { allMigrations } from '@ap/adapters'
import { CONNECTOR_MIGRATIONS, rlsFor } from '@ap/connectors'
import { DOCUMENT_MIGRATIONS } from '@ap/documents'
import { QUALITY_MIGRATIONS } from '@ap/quality'
import { ASSISTANT_MIGRATIONS, KEY_MIGRATIONS } from '@ap/services'

/**
 * Migrations only add, so an older version still runs on a newer database and an upgrade can be undone by going back.
 * A change the old code cannot live with is named `breaking: ...`; old code then refuses to start and the upgrade
 * script restores the backup instead. This test cannot see one kind of break: a new unique index or constraint on a
 * table that already exists also breaks old code, and must be marked by hand.
 */
// data fixes that old code is fine with; a breaking mark would take away the easy way back for nothing
const ALLOWED: Record<string, string> = {
  'core:26': 'backfill of the mode of old test runs',
  'core:52': 'numbers the customer texts that are there, and leaves only the newest live, which is the one old code reads too',
}

const lists = {
  core: allMigrations().map((m) => ({ id: m.id, name: m.name, sql: m.sql() })),
  quality: QUALITY_MIGRATIONS.map((m) => ({ id: m.id, name: m.name, sql: m.sql() })),
  connector: CONNECTOR_MIGRATIONS.map((m) => ({ id: m.id, name: m.name, sql: m.sql + '\n' + rlsFor(m.tables) })),
  document: DOCUMENT_MIGRATIONS.map((m) => ({ id: m.id, name: m.name, sql: m.sql + '\n' + rlsFor(m.tables) })),
  assistant: ASSISTANT_MIGRATIONS.map((m) => ({ id: m.id, name: m.name, sql: m.sql + '\n' + rlsFor(m.tables) })),
  key: KEY_MIGRATIONS.map((m) => ({ id: m.id, name: m.name, sql: m.sql + '\n' + rlsFor(m.tables) })),
}

/** What the SQL does that an older version could not live with. */
export function problems(sql: string): string[] {
  const text = sql.replace(/--[^\n]*/g, '').replace(/'(?:[^']|'')*'/g, "''").toLowerCase()
  // `do $$ begin ... end $$` blocks hold statements of their own
  const statements = text.split(/;|\$\$|\b(?:begin|then|else|loop)\b/).map((s) => s.trim().replace(/\s+/g, ' ')).filter(Boolean)
  const bad: string[] = []
  for (const s of statements) {
    // replacing a row level security policy drops it and makes it again in the same migration
    const policy = /^drop policy if exists (\S+) on (\S+)/.exec(s)
    if (policy && statements.some((x) => x.startsWith(`create policy ${policy[1]} on ${policy[2]} `))) continue
    if (/^(drop|truncate|delete|update)\b/.test(s)) bad.push(s)
    else if (/^alter table\b/.test(s)) {
      if (/\b(drop|rename|alter column)\b/.test(s)) bad.push(s)
      else if (s.split(/,\s*(?=add )/).some((c) => /\badd (column )?/.test(c) && /\bnot null\b/.test(c) && !/\bdefault\b/.test(c))) bad.push(s)
    }
  }
  return bad
}

describe('migrations only add', () => {
  it('unless the name says they break older versions', () => {
    const found: string[] = []
    for (const [list, migrations] of Object.entries(lists)) {
      for (const m of migrations) {
        if (m.name.startsWith('breaking:') || ALLOWED[`${list}:${m.id}`]) continue
        for (const s of problems(m.sql)) found.push(`${list}:${m.id} ${s.slice(0, 120)}`)
      }
    }
    expect(found).toEqual([])
  })

  it('the check sees what it should, and only at the start of a statement', () => {
    for (const s of [
      'drop table runs', 'truncate runs', 'delete from runs', 'update runs set mode = 1', 'alter table runs drop column mode',
      'alter table runs rename to jobs', 'alter table runs alter column mode type int', 'alter table runs add column x int not null',
      'do $$ begin drop table runs; end $$', 'drop policy if exists p on t',
    ]) expect(problems(s), s).toHaveLength(1)
    for (const s of [
      'create table t (r text references x on delete cascade)', "alter table runs add column x int not null default 0",
      'drop policy if exists p on t; create policy p on t using (true)', "insert into t values ('drop table x')",
      'grant select, insert, update, delete on t to ap_app', 'create index if not exists i on t (a)',
    ]) expect(problems(s), s).toEqual([])
  })
})
