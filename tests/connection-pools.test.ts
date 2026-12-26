import { describe, expect, it, vi } from 'vitest'
import { pgDriverFromPool, createSqlDatabase } from '@ap/connectors'
import { ConnectionService } from '@ap/services'
import { basicLib, miniPlatform, T } from './helpers.ts'

describe('one pool per client database', () => {
  async function setup() {
    const p = await miniPlatform(basicLib)
    const made: string[] = []
    const closed: string[] = []
    let secret = 'one'
    let broken = false
    const service = new ConnectionService(p.root, { get: async () => secret }, {
      database: {
        counted: async (c) => {
          if (broken) throw new Error('no route')
          made.push(c.secret!)
          const db = { query: async () => [], exec: async () => {}, transaction: async (fn: any) => fn(db), close: async () => void closed.push(c.secret!) }
          return db
        },
      },
      http: {},
    }, undefined, 50)
    const row = { name: 'erp', env: 'live' as const, kind: 'counted', settings: {}, readOnly: true, secretRef: 'AP_CONNECTION_ERP' }
    await service.upsert(T, row)
    return { p, service, made, closed, set: (s: string) => (secret = s), breakIt: (b: boolean) => (broken = b) }
  }

  it('ten calls make one pool, a new secret replaces it, and closing closes it', async () => {
    const t = await setup()
    await Promise.all(Array.from({ length: 10 }, () => t.service.database(T, 'erp', 'live')))
    await (await t.service.database(T, 'erp', 'live')).query('select 1')
    expect([t.made, t.closed]).toEqual([['one'], []])
    t.set('two')
    await t.service.database(T, 'erp', 'live')
    await t.service.database(T, 'erp', 'live')
    await vi.waitFor(() => expect([t.made, t.closed]).toEqual([['one', 'two'], ['one']]))
    await t.service.close()
    expect(t.closed).toEqual(['one', 'two'])
    await t.p.close()
  })

  it('a replaced pool stays open while a box that holds it still asks it', async () => {
    const t = await setup()
    const held = await t.service.database(T, 'erp', 'live')
    t.set('two')
    // the test moves the clock itself: on a busy computer a real wait of 20 ms can last longer than the 50 ms a pool is kept
    vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
    try {
      await t.service.database(T, 'erp', 'live')
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(20)
        await held.query('select 1')
      }
      await vi.advanceTimersByTimeAsync(49)
      expect(t.closed).toEqual([])
      await vi.advanceTimersByTimeAsync(20)
      expect(t.closed).toEqual(['one'])
    } finally {
      vi.useRealTimers()
    }
    await t.p.close()
  })

  it('a pool that could not be made is tried again', async () => {
    const t = await setup()
    t.breakIt(true)
    await expect(t.service.database(T, 'erp', 'live')).rejects.toThrow('no route')
    t.breakIt(false)
    await t.service.database(T, 'erp', 'live')
    expect(t.made).toEqual(['one'])
    await t.p.close()
  })

  it('closing the platform closes the pools, and a SQL database closes its pool', async () => {
    const t = await setup()
    let closes = 0
    const close = t.p.services.connections.close.bind(t.p.services.connections)
    t.p.services.connections.close = async () => (closes++, close())
    await t.p.close()
    expect(closes).toBe(1)
    let ended = 0
    const db = createSqlDatabase(pgDriverFromPool({ connect: async () => Promise.reject(new Error('unused')), end: async () => void ended++ }))
    await (db as { close?: () => Promise<void> }).close!()
    expect(ended).toBe(1)
  })
})
