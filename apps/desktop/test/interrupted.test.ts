import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPlatform } from '@ap/control-api'

const dir = mkdtempSync(join(tmpdir(), 'jiffy-interrupted-'))
afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }))

describe('work a stopped app left behind', () => {
  it('is taken up again at once on the next start, and given up after its attempts', async () => {
    const db = join(dir, 'db')
    const first = await createPlatform({ dataDir: db, env: {} })
    await first.root.query("insert into tenants (id, name) values ('t1', 'T1')")
    await first.queue.enqueue({ tenantId: 't1', queue: 'jobs', payload: {} })
    expect(await first.queue.claim('jobs')).toMatchObject({ attempts: 1 })
    await first.close() // quit in the middle of the work

    const second = await createPlatform({ dataDir: db, env: {} })
    try {
      expect(await second.queue.claim('jobs')).toBeUndefined()
      await second.queue.releaseActive('jobs')
      expect(await second.queue.claim('jobs')).toMatchObject({ attempts: 2 })
      // the platform gives a message five tries
      for (const attempts of [3, 4, 5]) {
        await second.queue.releaseActive('jobs')
        expect(await second.queue.claim('jobs')).toMatchObject({ attempts })
      }
      await second.queue.releaseActive('jobs')
      expect(await second.queue.claim('jobs')).toBeUndefined()
      expect(await second.queue.stats('jobs')).toEqual({ failed: 1 })
    } finally {
      await second.close()
    }
  }, 180_000)
})
