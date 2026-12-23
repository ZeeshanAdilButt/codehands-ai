import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { createPgliteDatabase } from '@ap/adapters'
import { createConsoleApp, createConsoleContext, DatabaseSetting, ensureFirstOwner, type ConsoleContext, type ConsoleOptions } from '../src/index.ts'

const PASS = 'a long test passphrase'
const SAVED = 'postgres://jiffy:hunter2-secret@db.example.com:5432/jiffy'
const FROM_ENV = 'postgres://ops:env-secret@env.example.com:5432/ops'
const HIDDEN = 'postgres://jiffy:****@db.example.com:5432/jiffy'

let scratch: string
let server: PGlite
/** A stand-in for the Postgres servers: what was opened, and addresses that are down. */
const opened: string[] = []
const down = new Set<string>()
const postgres: ConsoleOptions['postgres'] = {
  connect: async (url) => {
    if (down.has(url)) throw Object.assign(new Error(`connect ECONNREFUSED ${url}`), { code: 'ECONNREFUSED' })
    return { query: async (sql, params) => (await server.query(sql, params as any[])).rows as any[], end: async () => {} }
  },
  open: async (url) => {
    opened.push(url)
    return createPgliteDatabase()
  },
}
const context = (dataDir: string, env: NodeJS.ProcessEnv = {}) =>
  createConsoleContext({ repoRoot: scratch, dataDir, clientsDir: join(scratch, 'clients'), memory: true, postgres, env: { PATH: process.env.PATH, ...env } })

/** Starts the console on a data folder and signs three people in. */
async function start(dataDir: string, env: NodeJS.ProcessEnv = {}) {
  const c = await context(dataDir, env)
  const app = createConsoleApp(c)
  await ensureFirstOwner(c, { email: 'owner@test.local', password: PASS })
  const acc = c.p.accounts
  await acc.createWorkspace({ id: 'acme', name: 'Acme' }, 'test')
  await acc.createUser({ email: 'builder@test.local', password: PASS, role: 'agency-builder' })
  await acc.createUser({ email: 'client@test.local', password: PASS, role: 'client-admin', tenantId: 'acme' })
  const tokens: Record<string, string> = {}
  for (const who of ['owner', 'builder', 'client']) tokens[who] = (await acc.login(`${who}@test.local`, PASS)).token
  const call = async (method: string, path: string, body?: unknown, who = 'owner') => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'acme', authorization: `Bearer ${tokens[who]}` }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    expect(text).not.toMatch(/hunter2|env-secret/)
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  return { c, call }
}

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'jiffy-db-'))
  server = await PGlite.create()
}, 60000)
afterAll(async () => {
  await server.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('Database settings', () => {
  let data: string
  let at: { c: ConsoleContext; call: Awaited<ReturnType<typeof start>>['call'] }

  beforeAll(async () => {
    data = join(scratch, 'data')
    at = await start(data)
  }, 120000)
  afterAll(async () => {
    await at.c.close()
  })

  it('says the built-in database is in use, and where it is', async () => {
    const r = await at.call('GET', '/api/database')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ inUse: { source: 'builtin', folder: join(data, 'platform', 'db') }, saved: null, envSet: false, restartNeeded: false, desktop: false })
  })

  it('is the owner\'s alone', async () => {
    for (const who of ['builder', 'client']) {
      expect((await at.call('GET', '/api/database', undefined, who)).status, who).toBe(403)
      expect((await at.call('POST', '/api/database/test', { connectionString: SAVED }, who)).status, who).toBe(403)
      expect((await at.call('PUT', '/api/database', { connectionString: SAVED }, who)).status, who).toBe(403)
      expect((await at.call('DELETE', '/api/database', undefined, who)).status, who).toBe(403)
    }
  })

  it('tests a connection string and does not save one that fails', async () => {
    const good = await at.call('POST', '/api/database/test', { connectionString: SAVED })
    expect(good.body).toMatchObject({ ok: true, address: HIDDEN })
    down.add(SAVED)
    const bad = await at.call('POST', '/api/database/test', { connectionString: SAVED })
    expect(bad.body.ok).toBe(false)
    expect(bad.body.message).toMatch(/Nothing answered at db\.example\.com:5432/)
    const save = await at.call('PUT', '/api/database', { connectionString: SAVED })
    expect(save.status).toBe(400)
    expect(save.body.error).toMatch(/Not saved\. Nothing answered/)
    down.delete(SAVED)
    expect((await at.call('GET', '/api/database')).body.saved).toBeNull()
    expect((await at.call('POST', '/api/database/test', {})).status).toBe(400)
  })

  it('saves it encrypted for the next start, shows it with the password hidden and asks for a restart', async () => {
    const r = await at.call('PUT', '/api/database', { connectionString: `  ${SAVED}  ` })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ inUse: { source: 'builtin' }, saved: { address: HIDDEN }, restartNeeded: true })
    expect(readFileSync(join(data, 'database.enc.json'), 'utf8')).not.toContain('hunter2')
    // the saved one can be tested again without typing it
    expect((await at.call('POST', '/api/database/test', {})).body).toMatchObject({ ok: true, address: HIDDEN })
    // it is not a connection secret a workflow could be pointed at
    expect((await at.call('GET', '/api/vault')).body.names ?? []).toEqual([])
    expect(await at.c.vault.names()).toEqual([])
    expect(at.c.env.DATABASE_URL).toBeUndefined()
  })

  it('uses the saved database at the next start', async () => {
    opened.length = 0
    const next = await start(data)
    try {
      expect(opened).toEqual([SAVED])
      expect((await next.call('GET', '/api/database')).body).toMatchObject({ inUse: { source: 'saved', address: HIDDEN }, saved: { address: HIDDEN }, envSet: false, restartNeeded: false })
      const back = await next.call('DELETE', '/api/database')
      expect(back.body).toMatchObject({ inUse: { source: 'saved' }, saved: null, restartNeeded: true })
    } finally {
      await next.c.close()
    }
    expect(await new DatabaseSetting(data).saved()).toBeUndefined()
  }, 120000)

  it('lets DATABASE_URL in the environment win', async () => {
    const dir = join(scratch, 'data-env')
    await new DatabaseSetting(dir).save(SAVED)
    opened.length = 0
    const next = await start(dir, { DATABASE_URL: FROM_ENV, AP_EXECUTION_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' })
    try {
      expect(opened).toEqual([FROM_ENV])
      expect((await next.call('GET', '/api/database')).body).toMatchObject({ inUse: { source: 'environment', address: 'postgres://ops:****@env.example.com:5432/ops' }, saved: { address: HIDDEN }, envSet: true, restartNeeded: false })
      // saving while it is set changes nothing at the next start
      expect((await next.call('PUT', '/api/database', { connectionString: SAVED })).body).toMatchObject({ envSet: true, restartNeeded: false })
    } finally {
      await next.c.close()
    }
  }, 120000)

  it('does not start on another database when the saved one cannot be used', async () => {
    const dir = join(scratch, 'data-down')
    await new DatabaseSetting(dir).save(SAVED)
    opened.length = 0
    down.add(SAVED)
    const e = await context(dir).then(() => undefined, (x: Error) => x)
    down.delete(SAVED)
    expect(e?.message).toMatch(/saved database .*could not be used: Nothing answered/)
    expect(e?.message).toContain(join(dir, 'database.enc.json'))
    expect(e?.message).not.toContain('hunter2')
    expect(opened).toEqual([])
  })

  it('does not start on the built-in database when the saved choice cannot be opened', async () => {
    const dir = join(scratch, 'data-locked')
    await new DatabaseSetting(dir, 'one passphrase').save(SAVED)
    expect(existsSync(join(dir, 'database.enc.json'))).toBe(true)
    const e = await context(dir, { JIFFY_VAULT_KEY: 'another passphrase' }).then(() => undefined, (x: Error) => x)
    expect(e?.message).toMatch(/saved database choice .*could not be opened/)
    expect(e?.message).toContain(join(dir, 'database.enc.json'))
  })
})
