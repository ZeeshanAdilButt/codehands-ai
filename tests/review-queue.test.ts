import { describe, it, expect } from 'vitest'
import { createPgliteDatabase } from '@ap/adapters'
import { miniPlatform, T } from './helpers.ts'

/** The review queue stays quick on the embedded database. */

describe('embedded database statistics', () => {
  // tests/outside-db.ts replaces createPgliteDatabase with real Postgres and ignores analyzeMs
  it.skipIf(!!process.env.AP_TEST_ON_POSTGRES)('analyzes the tables by itself, again and again', async () => {
    const db = await createPgliteDatabase({ analyzeMs: 50 })
    try {
      await db.exec('create table things (n int); insert into things select generate_series(1,500)')
      const counted = async () => Number((await db.query(`select reltuples from pg_class where relname = 'things'`))[0]!.reltuples)
      await expect.poll(counted, { timeout: 20_000 }).toBe(500)
    } finally {
      await db.close()
    }
  })
})

describe('the review queue', () => {
  it('counts the earlier corrections of the same workflow and box', async () => {
    const p = await miniPlatform([])
    try {
      const db = p.root.forTenant(T)
      const run = (id: string, workflow: string) => db.query(`insert into runs (id, tenant_id, workflow, status, mode) values ($1,$2,$3,'waiting','live')`, [id, T, workflow])
      const ask = (id: string, workflow: string, node: string) => db.query(`insert into reviews (id, tenant_id, run_id, node_id, workflow, status) values ($1,$2,$1,$3,$4,'asked')`, [id, T, node, workflow])
      for (const [id, wf] of [['a', 'orders'], ['b', 'orders'], ['c', 'bills']] as const) await run(id, wf)
      await ask('a', 'orders', 'desk')
      await ask('b', 'orders', 'other')
      await ask('c', 'bills', 'desk')
      for (const [i, r] of ['a', 'a', 'b'].entries()) await db.query(`insert into feedback (id, tenant_id, review_id, run_id, node_id) values ($1,$2,'x',$3,'desk')`, [`f${i}`, T, r])
      const open = await p.services.runs.openReviews(T)
      expect(Object.fromEntries(open.map((o) => [o.id, o.correctionsBefore]))).toEqual({ a: 3, b: 0, c: 0 })
    } finally {
      await p.close()
    }
  })
})
