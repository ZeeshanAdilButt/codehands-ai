import { describe, expect, it } from 'vitest'
import { basicLib, miniPlatform, T } from './helpers.ts'

describe('the lists people open have an index that fits', () => {
  it('explains each of them with the new index, as the application role', async () => {
    const p = await miniPlatform(basicLib)
    const plan = (sql: string, params: unknown[] = []) =>
      p.root.forTenant(T).transaction(async (tx) => {
        await tx.query('set local enable_seqscan = off')
        return (await tx.query(`explain ${sql}`, params)).map((r) => r['QUERY PLAN']).join('\n')
      })
    const cases: [string, string, unknown[]?][] = [
      ['runs_recent', 'select id from runs order by created_at desc limit 50'],
      ['runs_parent', 'select id from runs where parent_run_id = $1', ['run_x']],
      ['reviews_answered', `select id from reviews where tenant_id = $1 and status = 'answered' order by answered_at desc nulls last limit 50`, [T]],
      ['reviews_run', 'select id from reviews where tenant_id = $1 and run_id = $2', [T, 'run_x']],
      ['audit_log_recent', `select detail from audit_log where tenant_id = $1 order by id desc limit 10`, [T]],
      ['node_runs_box', 'select run_id from node_runs where node_id = $1 order by started_at desc nulls last limit 50', ['d']],
      ['events_node', 'select seq from events where run_id = $1 and node_id = $2', ['run_x', 'd']],
      ['test_results_case', 'select score from test_results where case_id = $1 order by created_at desc limit 1', ['case_x']],
      ['alerts_recent', 'select id from alerts order by fired_at desc limit 50'],
    ]
    for (const [index, sql, params] of cases) expect(await plan(sql, params), index).toContain(index)
    const queue = await p.root.query(`select indexname from pg_indexes where tablename = 'queue_messages'`)
    expect(queue.map((r) => r.indexname)).toEqual(expect.arrayContaining(['queue_waiting', 'queue_served', 'queue_run']))
    await p.close()
  })
})
