import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { PGlite } from '@electric-sql/pglite'
import { checkPostgres, createPgDatabase, createRoot, maskConnectionString, type ProbeConnect, type SqlDriver } from '@ap/adapters'
import { migrateAll } from '@ap/control-api'

const URL = 'postgres://jiffy:hunter2-secret@db.example.com:5432/jiffy'

/** PGlite stands in for the server: it is Postgres. `as` runs the check as another role (`set role`, which PGlite can undo). */
const on = (db: PGlite, as?: string): ProbeConnect => async () => {
  if (as) await db.exec(`set role ${as}`)
  return {
    query: async (sql, params) => (await db.query(sql, params as any[])).rows as any[],
    end: async () => {
      if (as) await db.exec('reset role')
    },
  }
}
const asRoot = (db: PGlite) => {
  const driver: SqlDriver = {
    query: async (sql, params) => (await db.query(sql, params as any[])).rows as any[],
    exec: async (sql) => void (await db.exec(sql)),
    tx: (fn) => db.transaction(async (t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any[], exec: async (sql) => void (await t.exec(sql)) })),
    close: () => db.close(),
  }
  return createRoot(driver)
}
const step = (r: Awaited<ReturnType<typeof checkPostgres>>, id: string) => r.steps.find((s) => s.id === id)
const leftovers = async (db: PGlite) => ({
  tables: (await db.query<{ n: number }>(`select count(*)::int as n from pg_tables where schemaname = 'public' and tablename like 'ap_probe%'`)).rows[0].n,
  roles: (await db.query<{ n: number }>(`select count(*)::int as n from pg_roles where rolname = 'ap_app'`)).rows[0].n,
})

let db: PGlite
beforeAll(async () => {
  db = await PGlite.create()
})
afterAll(async () => {
  await db.close()
})

describe('testing a Postgres database', () => {
  it('passes an empty database and leaves nothing behind', async () => {
    const r = await checkPostgres(URL, { connect: on(db) })
    expect(r.steps.map((s) => [s.id, s.ok])).toEqual([['reach', true], ['version', true], ['rights', true], ['rls', true]])
    expect(r.ok).toBe(true)
    expect(r.address).toBe('postgres://jiffy:****@db.example.com:5432/jiffy')
    expect(JSON.stringify(r)).not.toContain('hunter2')
    expect(await leftovers(db)).toEqual({ tables: 0, roles: 0 })
  })

  it('says when the user may not create tables', async () => {
    await db.exec('create role nobody_much login')
    const r = await checkPostgres(URL, { connect: on(db, 'nobody_much') })
    expect(r.ok).toBe(false)
    expect(step(r, 'rights')).toMatchObject({ ok: false })
    expect(r.message).toMatch(/may not create tables/)
    expect(await leftovers(db)).toEqual({ tables: 0, roles: 0 })
  })

  it('says when the user may create tables but not the row security role', async () => {
    await db.exec('create role table_maker login')
    await db.exec('grant create, usage on schema public to table_maker')
    const r = await checkPostgres(URL, { connect: on(db, 'table_maker') })
    expect(r.ok).toBe(false)
    expect(step(r, 'rights')).toMatchObject({ ok: false })
    expect(r.message).toMatch(/ap_app/)
    expect(r.message).toMatch(/CREATEROLE/)
    expect(await leftovers(db)).toEqual({ tables: 0, roles: 0 })
  })

  it('refuses a database that already holds tables of the same names from something else', async () => {
    const other = await PGlite.create()
    await other.exec('create table users (name text)')
    const r = await checkPostgres(URL, { connect: on(other) })
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/empty database/)
    await other.close()
  })

  it('passes a database this app set up before, and refuses a login that would not see its rows', async () => {
    const used = await PGlite.create()
    await migrateAll(asRoot(used))
    expect((await checkPostgres(URL, { connect: on(used) })).ok).toBe(true)
    await used.exec('create role second_login login')
    await used.exec('grant ap_app to second_login')
    await used.exec('grant create, usage on schema public to second_login')
    await used.exec('grant all on all tables in schema public to second_login')
    const r = await checkPostgres(URL, { connect: on(used, 'second_login') })
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/does not own/)
    await used.close()
  })

  it('refuses a server older than 14', async () => {
    const old: ProbeConnect = async () => ({ query: async () => [{ version_num: '130012', version: '13.12' }], end: async () => {} })
    const r = await checkPostgres(URL, { connect: old })
    expect(r.ok).toBe(false)
    expect(step(r, 'version')).toMatchObject({ ok: false })
    expect(r.message).toMatch(/13\.12.*14 or newer/)
  })
})

describe('plain reasons when the server cannot be used (the real client)', () => {
  const sockets: Socket[] = []
  let silent: Server
  let silentPort = 0
  let closedPort = 0
  beforeAll(async () => {
    const listen = (s: Server) => new Promise<number>((done) => s.listen(0, '127.0.0.1', () => done((s.address() as { port: number }).port)))
    silent = createServer((s) => void sockets.push(s))
    silentPort = await listen(silent)
    const gone = createServer()
    closedPort = await listen(gone)
    await new Promise((done) => gone.close(done))
  })
  afterAll(async () => {
    for (const s of sockets) s.destroy()
    await new Promise((done) => silent.close(done))
  })

  const tried = async (url: string, timeoutMs = 700) => {
    const r = await checkPostgres(url, { timeoutMs })
    expect(r.ok).toBe(false)
    expect(r.steps).toHaveLength(1)
    expect(r.steps[0]).toMatchObject({ id: 'reach', ok: false })
    expect(JSON.stringify(r)).not.toContain('hunter2')
    return r.message
  }

  it('nothing listening', async () => {
    expect(await tried(`postgres://jiffy:hunter2@127.0.0.1:${closedPort}/jiffy`)).toMatch(new RegExp(`Nothing answered at 127\\.0\\.0\\.1:${closedPort}`))
  })
  it('a server that says nothing', async () => {
    expect(await tried(`postgres://jiffy:hunter2@127.0.0.1:${silentPort}/jiffy`)).toMatch(/No answer .* in 1 second/)
  })
  it('a name that does not exist', async () => {
    // a name lookup can take seconds on a busy machine
    expect(await tried('postgres://jiffy:hunter2@no-such-host.invalid:5432/jiffy', 30_000)).toMatch(/No server called "no-such-host\.invalid"/)
  })
})

describe('a Postgres that drops a connection', () => {
  it('logs one plain line, and the next query connects again', async () => {
    // just enough of the wire protocol: let the client in, answer every query with nothing
    const message = (type: string, body: Buffer) => Buffer.concat([Buffer.from(type), Buffer.from([0, 0, 0, body.length + 4]), body])
    const ready = message('Z', Buffer.from('I'))
    const sockets: Socket[] = []
    const server = createServer((socket) => {
      sockets.push(socket)
      let started = false
      socket.on('error', () => {})
      socket.on('data', () => {
        socket.write(Buffer.concat(started ? [message('I', Buffer.alloc(0)), ready] : [message('R', Buffer.alloc(4)), ready]))
        started = true
      })
    })
    const port = await new Promise<number>((done) => server.listen(0, '127.0.0.1', () => done((server.address() as { port: number }).port)))
    const written: string[] = []
    const said = vi.spyOn(process.stderr, 'write').mockImplementation((s) => (written.push(String(s)), true))
    const root = createPgDatabase(`postgres://jiffy:hunter2@127.0.0.1:${port}/jiffy`)
    try {
      await root.query('select 1')
      sockets[0].destroy()
      await vi.waitFor(() => expect(said).toHaveBeenCalled())
      expect(written.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ level: 'warn', event: 'database connection lost' })])
      expect(written.join('')).not.toContain('hunter2')
      expect(await root.query('select 1')).toEqual([])
      expect(sockets).toHaveLength(2)
    } finally {
      said.mockRestore()
      await root.close()
      for (const s of sockets) s.destroy()
      await new Promise((done) => server.close(done))
    }
  })
})

describe('connection strings', () => {
  it('are shown with the password hidden and nothing else from the query', () => {
    expect(maskConnectionString('postgresql://jiffy:hunter2@db.internal:5433/app?sslmode=require')).toBe('postgres://jiffy:****@db.internal:5433/app?sslmode=require')
    const viaQuery = maskConnectionString('postgres://jiffy@db.internal/app?password=hunter2')
    expect(viaQuery).toBe('postgres://jiffy:****@db.internal:5432/app')
    expect(maskConnectionString('postgres://jiffy@db.internal/app')).not.toContain('****')
    const prev = process.env.PGPASSWORD
    process.env.PGPASSWORD = 'env-password'
    try {
      expect(maskConnectionString('postgres://jiffy@db.internal/app')).not.toContain('****')
    } finally {
      if (prev === undefined) delete process.env.PGPASSWORD
      else process.env.PGPASSWORD = prev
    }
  })

  it('keep a password from PGPASSWORD out of what the server answers', async () => {
    const prev = process.env.PGPASSWORD
    process.env.PGPASSWORD = 'env-password'
    try {
      const r = await checkPostgres('postgres://jiffy@db.internal/app', { connect: async () => { throw Object.assign(new Error('refused env-password here'), { code: 'XX000' }) } })
      expect(r.ok).toBe(false)
      expect(JSON.stringify(r)).not.toContain('env-password')
    } finally {
      if (prev === undefined) delete process.env.PGPASSWORD
      else process.env.PGPASSWORD = prev
    }
  })

  it('are refused, without echoing them, when they cannot be read safely', async () => {
    for (const bad of ['host=db user=jiffy password=hunter2', 'mysql://jiffy:hunter2@db/app', 'postgres://jiffy:hunter2/x@db/app', 'postgres://jiffy:12?hunter2@db/app', 'postgres://jiffy:12#hunter2@db/app', 'postgres://jiffy:hu#nter2@db/app']) {
      let connected = false
      const r = await checkPostgres(bad, { connect: async () => { connected = true; throw new Error('no') } })
      expect(r.ok, bad).toBe(false)
      expect(connected, bad).toBe(false)
      expect(JSON.stringify(r), bad).not.toContain('nter2')
      expect(maskConnectionString(bad), bad).not.toContain('nter2')
      expect(r.message, bad).toMatch(/postgres:\/\/|encoded/)
    }
  })
})
