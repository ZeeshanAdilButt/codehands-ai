import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { FileVault } from '@ap/adapters'
import { createPlatform, type Platform } from '@ap/control-api'
import { serverOptions } from '../apps/cli/src/server.ts'
import { createHostedApp } from '../apps/cli/src/web.ts'

/** A server saves the secrets typed on screen, in an encrypted file its API and worker both read. */
const KEY = 'a server vault key of some length'
const owner = { authorization: 'Bearer k-test', 'x-tenant-id': 'acme', 'x-role': 'agency-owner', 'content-type': 'application/json' }
let dir: string
const platforms: Platform[] = []

async function server(env: Record<string, string>, database?: Platform['root']) {
  const p = await createPlatform({ ...serverOptions(env), env, database, consoleUrl: 'https://app.example.test', publicUrl: 'https://app.example.test' })
  platforms.push(p)
  await p.services.admin.ensureTenant('acme')
  await p.services.admin.ensureTenant('other')
  return p
}
const appOf = (p: Platform) => createHostedApp(p, join(dir, 'no-web'))
const send = (app: ReturnType<typeof appOf>, method: string, path: string, body?: unknown, headers: Record<string, string> = owner) =>
  app.request(path, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ch-secrets-'))
  process.env.AP_API_KEY = 'k-test'
})
afterAll(async () => {
  delete process.env.AP_API_KEY
  for (const p of platforms.reverse()) await p.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('secrets on a server', () => {
  it('saves a typed connection secret and a Slack signing secret that a second process reads', async () => {
    const env = { JIFFY_VAULT_KEY: KEY, AP_SECRETS_DIR: join(dir, 'secrets') }
    const api = await server(env)
    const app = appOf(api)

    const saved = await send(app, 'PUT', '/v1/connections/records/setup', { kind: 'rest', values: { baseUrl: 'https://records.example.test', authType: 'bearer' }, secret: { token: 'typed-token-value' }, readOnly: false })
    expect(saved.status).toBe(200)
    const text = await saved.text()
    expect(JSON.parse(text)).toMatchObject({ secretStored: true, secretRef: 'ws/acme/records/live' })
    expect(text).not.toContain('typed-token-value')
    expect((await send(app, 'PUT', '/v1/sources/chat', { kind: 'slack', workflow: 'triage', signingSecret: 'signing-value' })).status).toBe(200)

    // the worker is another process on the same folder and database
    const worker = await server(env, api.root)
    expect(await worker.vault.get('ws/acme/records/live')).toBe('typed-token-value')
    expect(await worker.vault.get('slack-signing:acme:chat')).toBe('signing-value')
    expect(readFileSync(join(dir, 'secrets', 'vault.enc.json'), 'utf8')).not.toContain('typed-token-value')

    for (const path of ['/v1/connections', '/v1/vault']) {
      const seen = await (await send(app, 'GET', path)).text()
      expect(seen, path).not.toContain('typed-token-value')
    }
    expect(await (await send(app, 'GET', '/v1/vault')).json()).toMatchObject({ writable: true, ok: true, stored: 2 })
    expect(await (await send(app, 'GET', '/v1/vault', undefined, { ...owner, 'x-tenant-id': 'other' })).json()).toMatchObject({ stored: 0 })

    const replaced = await send(app, 'PUT', '/v1/connections/records/secret', { secret: { token: 'second-token-value' } })
    expect(replaced.status).toBe(200)
    expect(await worker.vault.get('ws/acme/records/live')).toBe('second-token-value')
    expect(await (await send(app, 'DELETE', '/v1/connections/records/secret')).json()).toMatchObject({ removed: true })
    expect(await worker.vault.get('ws/acme/records/live')).toBeUndefined()
  })

  it('never lets one workspace name the secret of another, or of the server', async () => {
    const api = await server({ JIFFY_VAULT_KEY: KEY, AP_SECRETS_DIR: join(dir, 'cross') })
    const app = appOf(api)
    for (const ref of ['ws/other/records/live', 'mcp:other:email', 'slack-signing:other:chat']) {
      const res = await send(app, 'PUT', '/v1/connections/records', { kind: 'rest', secretRef: ref })
      expect(res.status, ref).toBe(400)
    }
    const env = await send(app, 'PUT', '/v1/connections/records/setup', { kind: 'rest', values: { baseUrl: 'https://records.example.test', authType: 'bearer' }, envRef: 'JIFFY_VAULT_KEY' })
    expect(env.status).toBe(400)
    const staff = await send(app, 'PUT', '/v1/connections/records/setup', { kind: 'rest', values: {} }, { ...owner, 'x-role': 'client-admin' })
    expect(staff.status).toBe(403)
  })

  it('stays read only without a key, and says what to set', async () => {
    const api = await server({ AP_SECRETS_DIR: join(dir, 'none') })
    const app = appOf(api)
    const res = await send(app, 'PUT', '/v1/connections/records/setup', { kind: 'rest', values: { baseUrl: 'https://records.example.test', authType: 'bearer' }, secret: { token: 't' } })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toContain('JIFFY_VAULT_KEY')
    expect((await send(app, 'PUT', '/v1/sources/chat', { kind: 'slack', workflow: 'triage', signingSecret: 's' })).status).toBe(400)
    expect(await (await send(app, 'GET', '/v1/vault')).json()).toMatchObject({ writable: false })
    expect(await (await send(app, 'GET', '/v1/features')).json()).toMatchObject({ storeSecrets: false, slackEvents: { available: false } })
    expect(existsSync(join(dir, 'none'))).toBe(false)
  })

  it('refuses a key that is too short to protect anything', () => {
    expect(() => serverOptions({ JIFFY_VAULT_KEY: 'short', AP_SECRETS_DIR: dir })).toThrow(/24/)
  })
})

describe('the vault file under two writers', () => {
  it('waits for the other writer, and clears a lock left by one that died', async () => {
    const file = join(dir, 'lock', 'vault.enc.json')
    const vault = new FileVault({ file, passphrase: KEY })
    await vault.set('first', '1')
    writeFileSync(file + '.lock', '')
    let done = false
    const waiting = vault.set('second', '2').then(() => (done = true))
    await new Promise((r) => setTimeout(r, 300))
    expect(done).toBe(false)
    rmSync(file + '.lock')
    await waiting

    writeFileSync(file + '.lock', '')
    const old = new Date(Date.now() - 60_000)
    utimesSync(file + '.lock', old, old)
    await vault.set('third', '3')
    expect(await vault.names()).toEqual(['first', 'second', 'third'])
    expect(existsSync(file + '.lock')).toBe(false)
  })

  it('keeps every secret when two processes write at once', async () => {
    const file = join(dir, 'two', 'vault.enc.json')
    const script = join(dir, 'write.mjs')
    const source = pathToFileURL(fileURLToPath(new URL('../packages/adapters/src/vault.ts', import.meta.url))).href
    writeFileSync(script, `import { FileVault } from ${JSON.stringify(source)}
const [file, who] = process.argv.slice(2)
const vault = new FileVault({ file, passphrase: ${JSON.stringify(KEY)} })
for (let i = 0; i < 20; i++) await vault.set(who + i, 'v')
`)
    const env = { ...process.env }
    delete env.ANTHROPIC_API_KEY
    const run = (who: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', script, file, who], { env, cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'ignore', 'inherit'] })
        child.on('error', reject)
        child.on('exit', (code) => resolve(code ?? 1))
      })
    expect(await Promise.all([run('a'), run('b')])).toEqual([0, 0])
    expect(await new FileVault({ file, passphrase: KEY }).names()).toHaveLength(40)
  })
})
