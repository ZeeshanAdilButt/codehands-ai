import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { TENANT_TABLES } from './migrations.ts'

/**
 * Can this Postgres be used? Reachable, new enough, the rights the app needs and row security that keeps workspaces
 * apart. The last two are tried for real inside one transaction that is always rolled back, so nothing is left behind.
 *
 * A connection string is a secret. Nothing here returns it, and no message is built from text that may hold the
 * password.
 */
export const MIN_POSTGRES = 14

export interface ProbeClient {
  query(sql: string, params?: unknown[]): Promise<any[]>
  end(): Promise<void>
}
export type ProbeConnect = (connectionString: string, o: { timeoutMs: number }) => Promise<ProbeClient>

export type CheckStep = 'reach' | 'version' | 'rights' | 'rls'
export interface DatabaseCheck {
  ok: boolean
  /** The connection string with the password hidden; empty when it could not be read. */
  address: string
  /** The reason it cannot be used, or that it can. */
  message: string
  steps: { id: CheckStep; ok: boolean; detail: string }[]
}

const FORM = 'The connection string must look like postgres://user:password@host:5432/database.'
const ENCODE = 'The connection string could not be read. Characters such as ? / # in the password must be written in their encoded form (%3F, %2F, %23).'

/** What the client library will really use, which query parameters can change. Throws a message that echoes nothing. */
function readConnectionString(connectionString: string) {
  const text = connectionString.trim()
  if (!/^postgres(ql)?:\/\//i.test(text)) throw new Error(FORM)
  let url: URL
  try {
    url = new URL(text)
  } catch {
    throw new Error(ENCODE)
  }
  // an unencoded ? / or # in the password moves the rest of it into the path or the query
  if (url.hash || (url.pathname + url.search).includes('@')) throw new Error(ENCODE)
  let client: { host: string; port: number; user?: string; database?: string; password?: unknown }
  try {
    client = new pg.Client({ connectionString: text }) as any
  } catch (e) {
    throw new Error((e as { code?: string }).code === 'ENOENT' ? 'A certificate file named in the connection string could not be read.' : ENCODE)
  }
  const { host, port, user, database } = client
  // the real one, also when it comes from PGPASSWORD: it is taken out of what the server answers
  const password = typeof client.password === 'string' && client.password ? client.password : undefined
  const shown = !!(url.password || url.searchParams.get('password'))
  const sslmode = url.searchParams.get('sslmode')
  const who = user ? `${encodeURIComponent(user)}${shown ? ':****' : ''}@` : ''
  const address = `postgres://${who}${host.includes(':') ? `[${host}]` : host}:${port}/${database ?? ''}${sslmode && /^[a-z-]+$/.test(sslmode) ? `?sslmode=${sslmode}` : ''}`
  return { text, address, host, port, database: database ?? '', password }
}

export function maskConnectionString(connectionString: string): string {
  try {
    return readConnectionString(connectionString).address
  } catch {
    return 'a connection string that cannot be shown'
  }
}

export const connectPostgres: ProbeConnect = async (connectionString, { timeoutMs }) => {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: timeoutMs, query_timeout: timeoutMs })
  client.on('error', () => {})
  await client.connect()
  return { query: async (sql, params) => (await client.query(sql, params as any[])).rows, end: () => client.end() }
}

function reason(e: any, t: ReturnType<typeof readConnectionString>, timeoutMs: number): string {
  // a name with two addresses (localhost) fails as an AggregateError with the code on the inner errors
  const code: string | undefined = e?.code ?? e?.errors?.[0]?.code
  const message = String(e?.message ?? '')
  const at = `${t.host}:${t.port}`
  const seconds = Math.ceil(timeoutMs / 1000)
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `No server called "${t.host}" was found. Check the host name.`
  if (code === 'ECONNREFUSED') return `Nothing answered at ${at}. Check that Postgres is running there and that the host and port are right.`
  if (code === 'ETIMEDOUT' || /timeout|timed out/i.test(message)) return `No answer from ${at} in ${seconds} second${seconds === 1 ? '' : 's'}. Check the address; a firewall may be in the way.`
  if (code === '28P01') return 'The user name or password was refused.'
  if (code === '28000') return 'The server refused this login. Check the user name and that the server lets this machine in; many servers need ?sslmode=require.'
  if (code === '3D000') return `There is no database called "${t.database}" on this server. Create it first.`
  if (/does not support SSL/i.test(message)) return 'The server does not accept encrypted connections. Remove sslmode from the connection string, or turn SSL on at the server.'
  if (/certificate|self.signed/i.test(message)) return "The server's certificate could not be verified. Add sslrootcert with the provider's certificate file, or use sslmode=no-verify (encrypted, but the server is not checked)."
  if (code === 'ECONNRESET' || /terminated unexpectedly/i.test(message)) return `The server at ${at} closed the connection. Check the port, and whether it needs ?sslmode=require.`
  // only an answer from Postgres itself (a five character SQLSTATE) is passed on
  if (code && /^[0-9A-Z]{5}$/.test(code)) return `The server answered: ${t.password ? message.split(t.password).join('****') : message}`
  return `The connection failed${code && /^[A-Z_]+$/.test(code) ? ` (${code})` : ''}.`
}

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`

/** Tries what the first start does (and what every later query does), then rolls all of it back. */
async function probe(client: ProbeClient, add: (id: CheckStep, ok: boolean, detail: string) => void, explain: (e: unknown) => string) {
  const one = async (sql: string, params?: unknown[]) => (await client.query(sql, params))[0]
  let at: CheckStep = 'rights'
  const fail = (detail: string) => add(at, false, detail)
  await client.query('begin')
  try {
    const { user, schema } = await one('select current_user as user, current_schema() as schema')
    if (schema !== 'public') return fail(`Tables would be created in the schema "${schema}" instead of "public". Use a user without its own schema on the search path.`)
    if (!(await one(`select has_schema_privilege(current_user, 'public', 'CREATE') as ok`)).ok) {
      return fail(`The user "${user}" may not create tables in this database. Make it the database owner, or run: GRANT CREATE ON SCHEMA public TO ${quoted(user)}.`)
    }

    const names = new Set((await client.query(`select tablename from pg_tables where schemaname = 'public'`)).map((r) => r.tablename as string))
    const columns = names.has('schema_migrations')
      ? (await client.query(`select attname from pg_attribute where attrelid = 'public.schema_migrations'::regclass and attnum > 0 and not attisdropped`)).map((r) => r.attname)
      : undefined
    const ours = columns?.includes('id') && columns.includes('name')
    const taken = ['tenants', 'users', ...TENANT_TABLES].filter((n) => names.has(n))
    if (!ours && (columns || taken.length)) {
      return fail(`This database already has tables with names this app uses (${(columns ? ['schema_migrations', ...taken] : taken).slice(0, 3).join(', ')}), made by something else. Use an empty database.`)
    }
    if (names.has('runs')) {
      const r = await one(`select row_security_active('public.runs') as filtered, has_table_privilege('public.runs', 'select') as reads, has_table_privilege('public.runs', 'insert') as writes`)
      if (r.filtered || !r.reads || !r.writes) return fail(`The user "${user}" does not own the tables already in this database, so it would not see their rows. Use the user that set the database up.`)
    }

    // once the row security migration has run, the app no longer makes or grants the role
    const secured = ours && names.has('runs') && !!(await one('select 1 as yes from schema_migrations where id = 2'))
    const table = `public.ap_probe_${randomBytes(6).toString('hex')}`
    await client.query(`create table ${table} (tenant_id text not null)`)
    await client.query(`insert into ${table} values ('a'), ('b')`)
    await client.query(`alter table ${table} enable row level security`)
    await client.query(`create policy tenant_isolation on ${table} using (tenant_id = current_setting('app.tenant_id', true)) with check (tenant_id = current_setting('app.tenant_id', true))`)

    if (!secured) {
      const exists = !!(await one(`select 1 as yes from pg_roles where rolname = 'ap_app'`))
      try {
        if (!exists) await client.query('create role ap_app nologin')
        await client.query('grant ap_app to current_user')
      } catch (e) {
        if ((e as { code?: string }).code !== '42501') throw e
        return fail(
          exists
            ? `The role ap_app, which keeps workspaces apart, already exists on this server and "${user}" may not use it. Ask the database administrator to run: GRANT ap_app TO ${quoted(user)} WITH ADMIN OPTION.`
            : `The user "${user}" may not create the role ap_app, which keeps workspaces apart. Give it CREATEROLE: ALTER ROLE ${quoted(user)} CREATEROLE.`,
        )
      }
    }
    await client.query('grant usage on schema public to ap_app')
    await client.query(`grant select on ${table} to ap_app`)
    add('rights', true, `The user "${user}" has the rights the app needs.`)

    at = 'rls'
    try {
      await client.query('set local role ap_app')
    } catch (e) {
      if ((e as { code?: string }).code !== '42501') throw e
      return fail(`The user "${user}" cannot switch to the role ap_app. Ask the database administrator to run: GRANT ap_app TO ${quoted(user)}.`)
    }
    await client.query(`select set_config('app.tenant_id', 'a', true)`)
    const seen = await client.query(`select tenant_id from ${table}`)
    if (seen.length !== 1 || seen[0].tenant_id !== 'a') return fail('Row security does not keep workspaces apart here. The role ap_app must not be a superuser or have BYPASSRLS.')
    add('rls', true, 'Row security keeps workspaces apart.')
  } catch (e) {
    fail(explain(e))
  } finally {
    await client.query('rollback').catch(() => {})
  }
}

export async function checkPostgres(connectionString: string, o: { connect?: ProbeConnect; timeoutMs?: number } = {}): Promise<DatabaseCheck> {
  const timeoutMs = o.timeoutMs ?? 10_000
  const steps: DatabaseCheck['steps'] = []
  const add = (id: CheckStep, ok: boolean, detail: string) => void steps.push({ id, ok, detail })
  let address = ''
  const answer = (): DatabaseCheck => {
    const bad = steps.find((s) => !s.ok)
    return { ok: !bad, address, message: bad?.detail ?? 'This database can be used.', steps }
  }

  let target: ReturnType<typeof readConnectionString>
  try {
    target = readConnectionString(connectionString)
    address = target.address
  } catch (e) {
    add('reach', false, (e as Error).message)
    return answer()
  }
  const explain = (e: unknown) => reason(e, target, timeoutMs)
  let client: ProbeClient | undefined
  try {
    client = await (o.connect ?? connectPostgres)(target.text, { timeoutMs })
    const server = (await client.query(`select current_setting('server_version_num') as version_num, current_setting('server_version') as version`))[0]
    add('reach', true, `Connected to ${target.host}:${target.port}, database "${target.database}".`)
    const version = String(server.version).split(' ')[0]
    if (Number(server.version_num) < MIN_POSTGRES * 10_000) add('version', false, `The server runs Postgres ${version}. Version ${MIN_POSTGRES} or newer is needed.`)
    else {
      add('version', true, `Postgres ${version}.`)
      await probe(client, add, explain)
    }
  } catch (e) {
    add('reach', false, explain(e))
  } finally {
    await client?.end().catch(() => {})
  }
  return answer()
}

/** Only that the server answers and takes the login: what a start needs to know before it opens the database. */
export async function reachPostgres(connectionString: string, o: { connect?: ProbeConnect; timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 15_000
  const target = readConnectionString(connectionString)
  let client: ProbeClient | undefined
  try {
    client = await (o.connect ?? connectPostgres)(target.text, { timeoutMs })
    await client.query('select 1')
  } catch (e) {
    throw new Error(reason(e, target, timeoutMs))
  } finally {
    await client?.end().catch(() => {})
  }
}
