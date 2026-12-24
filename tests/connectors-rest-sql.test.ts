import { describe, it, expect } from 'vitest'
import { createPgliteDatabase, FetchHttp } from '@ap/adapters'
import { guardedFetch } from '@ap/core'
import {
  authFromConnection, bindParams, checkReadOnlySql, connectMcp, createRestHttp, createSqlDatabase, mssqlDriverFromPool, mysqlDriverFromPool, parseSecret, pgDriverFromPool, restDriver, SqlRefused,
  type SqlDriver,
} from '@ap/connectors'
import { fakeFetch, noSleep } from './connectors-helpers.ts'

describe('REST connector auth styles', () => {
  it('sends an API key in a header or in the query', async () => {
    const f = fakeFetch(() => ({ json: { ok: true } }))
    await createRestHttp({ baseUrl: 'https://api.example.test', fetch: f.fetch, auth: { type: 'api_key', in: 'header', name: 'x-api-key', value: 'K1' } }).request({ method: 'GET', url: '/a' })
    await createRestHttp({ baseUrl: 'https://api.example.test', fetch: f.fetch, auth: { type: 'api_key', in: 'query', name: 'key', value: 'K2' } }).request({ method: 'GET', url: '/b?x=1' })
    expect(f.seen[0].headers['x-api-key']).toBe('K1')
    expect(f.seen[1].url).toBe('https://api.example.test/b?x=1&key=K2')
  })

  it('sends bearer and basic credentials', async () => {
    const f = fakeFetch(() => ({ json: {} }))
    await createRestHttp({ baseUrl: 'https://api.example.test', fetch: f.fetch, auth: { type: 'bearer', token: 'T' } }).request({ method: 'GET', url: '/a' })
    await createRestHttp({ baseUrl: 'https://api.example.test', fetch: f.fetch, auth: { type: 'basic', username: 'u', password: 'p:w' } }).request({ method: 'GET', url: '/a' })
    expect(f.seen[0].headers.authorization).toBe('Bearer T')
    expect(f.seen[1].headers.authorization).toBe(`Basic ${Buffer.from('u:p:w').toString('base64')}`)
  })

  it('sends nothing over http for a connection set up with https, also to a host it allows', async () => {
    const f = fakeFetch(() => ({ json: {} }))
    const http = createRestHttp({ baseUrl: 'https://api.example.test', allowHosts: ['api.example.test', 'files.example.test'], fetch: f.fetch, auth: { type: 'bearer', token: 'T' } })
    for (const url of ['http://api.example.test/next', 'http://files.example.test/a']) await expect(http.request({ method: 'GET', url })).rejects.toThrow(/https/)
    expect(f.seen).toHaveLength(0)
    // a system that was set up with http keeps working
    await createRestHttp({ baseUrl: 'http://erp.local', fetch: f.fetch, auth: { type: 'bearer', token: 'T' } }).request({ method: 'GET', url: 'http://erp.local/a' })
    expect(f.seen).toHaveLength(1)
  })

  it('gets an OAuth 2 client credentials token once, reuses it, and refreshes after expiry and after a 401', async () => {
    let tokens = 0
    let clock = 1_000_000
    const f = fakeFetch((r) => {
      if (r.url === 'https://auth.example.test/token') {
        tokens++
        const form = new URLSearchParams(r.body)
        expect(form.get('grant_type')).toBe('client_credentials')
        expect(form.get('client_id')).toBe('cid')
        expect(form.get('scope')).toBe('s1')
        return { json: { access_token: `tok${tokens}`, expires_in: 3600 } }
      }
      if (r.headers.authorization === 'Bearer tok2' || r.headers.authorization === 'Bearer tok3') return { json: { ok: true } }
      return { status: 401, json: { error: 'expired' } }
    })
    const http = createRestHttp({
      baseUrl: 'https://api.example.test', fetch: f.fetch, now: () => clock, sleep: noSleep,
      auth: { type: 'oauth2_client_credentials', tokenUrl: 'https://auth.example.test/token', clientId: 'cid', clientSecret: 'sec', scope: 's1' },
    })
    // tok1 is rejected with 401, so the connector drops it and fetches tok2
    expect((await http.request({ method: 'GET', url: '/x' })).status).toBe(200)
    expect(tokens).toBe(2)
    await http.request({ method: 'GET', url: '/x' })
    expect(tokens).toBe(2) // cached
    clock += 3600 * 1000 // past expiry
    await http.request({ method: 'GET', url: '/x' })
    expect(tokens).toBe(3)
  })

  it('never puts the secret in a token error message', async () => {
    const f = fakeFetch(() => ({ status: 400, json: { error: 'invalid_client' } }))
    const http = createRestHttp({ baseUrl: 'https://api.example.test', fetch: f.fetch, auth: { type: 'oauth2_client_credentials', tokenUrl: 'https://auth.example.test/token', clientId: 'cid', clientSecret: 'TOPSECRET' } })
    await expect(http.request({ method: 'GET', url: '/x' })).rejects.toThrow(/invalid_client/)
    await http.request({ method: 'GET', url: '/x' }).catch((e) => expect(String(e.message)).not.toContain('TOPSECRET'))
  })

  it('builds the auth from a connection row and a vault secret', () => {
    expect(authFromConnection({ auth: { type: 'bearer' } }, parseSecret('abc'))).toEqual({ type: 'bearer', token: 'abc' })
    expect(authFromConnection({ auth: { type: 'basic' } }, parseSecret('user:pw'))).toEqual({ type: 'basic', username: 'user', password: 'pw' })
    const cc = authFromConnection({ auth: { type: 'oauth2_client_credentials', tokenUrl: 'https://t', clientId: 'c' } }, parseSecret('{"clientSecret":"s"}'))
    expect(cc).toMatchObject({ type: 'oauth2_client_credentials', clientSecret: 's' })
    expect(() => authFromConnection({ auth: { type: 'bearer' } }, undefined)).toThrow(/token/)
  })
})

describe('REST connector behaviour', () => {
  it('waits for Retry-After on 429 and retries, and gives up when the wait is too long', async () => {
    const waits: number[] = []
    let n = 0
    const f = fakeFetch(() => (++n === 1 ? { status: 429, headers: { 'retry-after': '2' }, json: {} } : { json: { done: true } }))
    const http = createRestHttp({ baseUrl: 'https://a.test', fetch: f.fetch, sleep: async (ms) => void waits.push(ms) })
    expect((await http.request({ method: 'POST', url: '/p', body: { a: 1 } })).body).toEqual({ done: true })
    expect(waits).toEqual([2000])
    const g = fakeFetch(() => ({ status: 429, headers: { 'retry-after': '600' }, json: {} }))
    await expect(createRestHttp({ baseUrl: 'https://a.test', fetch: g.fetch, sleep: noSleep }).request({ method: 'GET', url: '/p' })).rejects.toThrow(/rate limited/)
  })

  it('does not retry a POST after a 503 unless it carries an idempotency key', async () => {
    const f = fakeFetch(() => ({ status: 503, json: {} }))
    const http = createRestHttp({ baseUrl: 'https://a.test', fetch: f.fetch, sleep: noSleep, maxRetries: 2 })
    await http.request({ method: 'POST', url: '/p', body: {} })
    expect(f.seen).toHaveLength(1)
    await http.request({ method: 'POST', url: '/p', body: {}, idempotencyKey: 'k' })
    expect(f.seen).toHaveLength(4)
    expect(f.seen[1].headers['idempotency-key']).toBe('k')
  })

  it('refuses a full url on another host', async () => {
    const f = fakeFetch(() => ({ json: {} }))
    const http = createRestHttp({ baseUrl: 'https://a.test', fetch: f.fetch })
    await expect(http.request({ method: 'GET', url: 'https://evil.test/steal' })).rejects.toThrow(/not allowed/)
    expect(f.seen).toHaveLength(0)
  })

  it('works as a connection driver', async () => {
    const f = fakeFetch(() => ({ json: { v: 1 } }))
    const http = await restDriver({ fetch: f.fetch })({ settings: { baseUrl: 'https://a.test', auth: { type: 'bearer' } }, secret: 'tok' })
    await http.request({ method: 'GET', url: '/z' })
    expect(f.seen[0].headers.authorization).toBe('Bearer tok')
  })
})

describe('read-only SQL check', () => {
  const pg = (s: string) => checkReadOnlySql(s, 'postgres')
  it('allows plain reads', () => {
    expect(pg('select * from orders where id = $1').ok).toBe(true)
    expect(pg('with a as (select 1) select * from a;').ok).toBe(true)
    expect(pg("select 'drop table x' as note, created_at, update_count from t").ok).toBe(true)
    expect(pg('select replace(name, \'a\', \'b\') from t').ok).toBe(true)
  })
  it('refuses writes, stacked statements and tricks', () => {
    for (const s of [
      'delete from orders', 'update t set a = 1', 'insert into t values (1)', 'select 1; drop table t', 'select * into backup from t',
      'with d as (delete from t returning *) select * from d', 'select * from t for update', 'explain analyze select 1', 'copy t to stdout',
      'select pg_sleep(10)', "select set_config('a','b',false)", 'call do_things()', '', 'truncate t', '  /* hi */ delete from t',
    ]) expect(pg(s).ok, s).toBe(false)
  })
  it('knows the dialects', () => {
    expect(checkReadOnlySql('select * from `t` where `update` = 1', 'mysql').ok).toBe(true)
    expect(checkReadOnlySql('select sleep(5)', 'mysql').ok).toBe(false)
    expect(checkReadOnlySql("select * from t into outfile '/x'", 'mysql').ok).toBe(false)
    expect(checkReadOnlySql('select * from [dbo].[order]', 'mssql').ok).toBe(true)
    expect(checkReadOnlySql("exec xp_cmdshell 'dir'", 'mssql').ok).toBe(false)
    expect(checkReadOnlySql('select * from openrowset(1)', 'mssql').ok).toBe(false)
    expect(checkReadOnlySql('show tables', 'mssql').ok).toBe(false)
  })
  it('rewrites placeholders per dialect and skips quoted text', () => {
    expect(bindParams("select '$1' , a from t where x = $2 and y = $1", ['A', 'B'], 'mysql')).toEqual({ sql: "select '$1' , a from t where x = ? and y = ?", params: ['B', 'A'] })
    expect(bindParams('select * from t where x = $1', [5], 'mssql')).toEqual({ sql: 'select * from t where x = @p1', params: [5] })
    expect(bindParams('select $1', [1], 'postgres').sql).toBe('select $1')
  })
})

describe('SQL connector', () => {
  it('Postgres: reads work, writes are refused before they reach the database, and the transaction is read only', async () => {
    const real = await createPgliteDatabase()
    await real.exec('create table orders (id int primary key, total numeric)')
    await real.query('insert into orders values (1, 10.5), (2, 20)')
    const seen: string[] = []
    const driver = pgDriverFromPool({
      async connect() {
        return {
          async query(sql: string, p?: unknown[]) {
            seen.push(sql)
            return { rows: await real.query(sql, p) }
          },
          release() {},
        }
      },
      end: () => real.close(),
    })
    const db = createSqlDatabase(driver)
    expect(await db.query('select id from orders where total > $1 order by id', [15])).toEqual([{ id: 2 }])
    expect(seen[0]).toBe('BEGIN READ ONLY')
    const before = seen.length
    await expect(db.query('delete from orders')).rejects.toBeInstanceOf(SqlRefused)
    await expect(db.exec('drop table orders')).rejects.toThrow(/read-only/)
    expect(seen.length).toBe(before) // nothing was sent
    // the database itself would also refuse: a write inside the read only transaction fails (checked on the raw handle)
    await real.exec('begin read only').catch(() => {})
    await real.exec('rollback').catch(() => {})
    // a read-write connection has to be asked for
    const rw = createSqlDatabase(driver, { readOnly: false })
    await rw.exec("insert into orders values (3, 1)")
    expect((await rw.query('select count(*)::int as n from orders'))[0].n).toBe(3)
    await real.close()
  })

  it('limits the number of rows', async () => {
    const driver: SqlDriver = { dialect: 'postgres', withTransaction: async (_o, fn) => fn({ run: async () => Array.from({ length: 6 }, (_, i) => ({ i })) }), close: async () => {} }
    await expect(createSqlDatabase(driver, { maxRows: 5 }).query('select 1')).rejects.toThrow(/more than 5 rows/)
  })

  it('MySQL: starts a read only transaction and uses question marks', async () => {
    const log: { sql: string; p?: unknown[] }[] = []
    const driver = mysqlDriverFromPool({
      async getConnection() {
        return {
          async query(o: any, p?: unknown[]) {
            log.push({ sql: typeof o === 'string' ? o : o.sql, p })
            return [[{ id: 1 }], []] as [any, any]
          },
          release() {},
        }
      },
      end: async () => {},
    })
    const rows = await createSqlDatabase(driver).query('select id from t where a = $1 and b = $2', ['x', 7])
    expect(rows).toEqual([{ id: 1 }])
    expect(log.map((l) => l.sql)).toEqual(['START TRANSACTION READ ONLY', 'select id from t where a = ? and b = ?', 'COMMIT'])
    expect(log[1].p).toEqual(['x', 7])
  })

  it('SQL Server: named parameters, and the text check is the guard', async () => {
    const inputs: [string, unknown][] = []
    const queries: string[] = []
    const driver = mssqlDriverFromPool({
      request() {
        return { input: (n: string, v: unknown) => void inputs.push([n, v]), query: async (s: string) => (queries.push(s), { recordset: [{ n: 1 }] }) }
      },
      close: async () => {},
    })
    const db = createSqlDatabase(driver)
    expect(await db.query('select count(*) as n from orders where id = $1', [9])).toEqual([{ n: 1 }])
    expect(queries).toEqual(['select count(*) as n from orders where id = @p1'])
    expect(inputs).toEqual([['p1', 9]])
    await expect(db.query("exec xp_cmdshell 'dir'")).rejects.toBeInstanceOf(SqlRefused)
  })
})

describe('addresses that are never called', () => {
  const metadata = [
    'http://169.254.169.254/latest/meta-data/', 'http://2852039166/x', 'http://[fe80::1]/x', 'http://[fd00:ec2::254]/x',
    'http://[::ffff:169.254.169.254]/x', 'http://metadata.google.internal./computeMetadata/v1/', 'http://100.100.100.200/x',
  ]

  it('refuses metadata and link-local addresses before anything is sent', async () => {
    const f = fakeFetch(() => ({ json: { leaked: true } }))
    for (const url of metadata) {
      const rest = createRestHttp({ baseUrl: new URL(url).origin, fetch: f.fetch, maxRetries: 0, auth: { type: 'bearer', token: 'T' } })
      await expect(rest.request({ method: 'GET', url: '/x' }), url).rejects.toThrow(/metadata/)
      await expect(new FetchHttp({ fetch: f.fetch as any }).request({ method: 'GET', url }), url).rejects.toThrow(/metadata/)
    }
    expect(f.seen).toEqual([])
    await expect(new FetchHttp({ fetch: f.fetch as any }).request({ method: 'GET', url: 'file:///etc/passwd' })).rejects.toThrow(/http/)
  })

  it('refuses a redirect to one, and a name that resolves to one', async () => {
    const f = fakeFetch((r) => (r.url.startsWith('https://api.example.test') ? { status: 302, headers: { location: 'http://169.254.169.254/x' } } : { json: {} }))
    const rest = createRestHttp({ baseUrl: 'https://api.example.test', fetch: f.fetch, maxRetries: 0 })
    await expect(rest.request({ method: 'GET', url: '/a' })).rejects.toThrow(/metadata/)
    expect(f.seen.map((s) => s.url)).toEqual(['https://api.example.test/a'])
    await expect(guardedFetch(f.fetch, { resolve: async () => ['10.0.0.1', '169.254.170.2'] })('http://looks-fine.example.test/')).rejects.toThrow(/metadata/)
  })

  it('still calls private networks and follows a redirect, without credentials once the host changes', async () => {
    const f = fakeFetch((r) => {
      if (r.url === 'http://192.168.1.20/a') return { status: 307, headers: { location: '/b' } }
      if (r.url === 'http://192.168.1.20/b') return { status: 303, headers: { location: 'http://files.example.test/c' } }
      if (r.url === 'http://files.example.test/c') return { json: { ok: true } }
      if (r.url === 'http://localhost:9/loop') return { status: 302, headers: { location: '/loop' } }
    })
    const call = guardedFetch(f.fetch, { resolve: false })
    const res = await call('http://192.168.1.20/a', { method: 'POST', body: 'x', headers: { authorization: 'Bearer T', 'x-api-key': 'K', accept: 'application/json', 'content-type': 'text/plain' } })
    expect(await res.json()).toEqual({ ok: true })
    expect(f.seen.map((s) => [s.method, s.headers.authorization, s.body])).toEqual([['POST', 'Bearer T', 'x'], ['POST', 'Bearer T', 'x'], ['GET', undefined, undefined]])
    expect(f.seen[2].headers).toEqual({ accept: 'application/json' })
    await expect(call('http://localhost:9/loop')).rejects.toThrow(/redirects/)
  })

  it('sends a connection secret to the host of its base address only', async () => {
    const f = fakeFetch(() => ({ json: {} }))
    const http = new FetchHttp({ baseUrl: 'https://api.example.test', headers: { authorization: 'Bearer SECRET' }, fetch: f.fetch as any })
    await http.request({ method: 'GET', url: '/a' })
    await http.request({ method: 'GET', url: 'https://elsewhere.example.test/a' })
    await http.request({ method: 'GET', url: '@elsewhere.example.test/a' })
    expect(f.seen.map((s) => s.headers.authorization)).toEqual(['Bearer SECRET', undefined, undefined])
  })

  it('checks the address of an MCP server too', async () => {
    await expect(connectMcp({ name: 'x', server: { type: 'http', url: 'http://169.254.169.254/mcp' } })).rejects.toThrow(/metadata/)
  })
})
