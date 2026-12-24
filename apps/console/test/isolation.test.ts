import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { importComponent, setComponentImporter } from '@ap/builder'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
mkdirSync(join(repoRoot, '.data'), { recursive: true })
const scratch = mkdtempSync(join(repoRoot, '.data', 'iso-'))

function clientBox(clients: string) {
  const dir = join(clients, 'demo-shop', 'acme', 'components', 'code', 'fee')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'component.ts'), `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
const atTop = process.env.AP_TEST_SECRET ?? 'none'
export default defineComponent({ kind: 'code', name: 'code/fee', description: atTop, config: z.object({}), input: z.object({}), output: z.object({ n: z.number() }), async run() { return { n: 1 } } })
`)
}

async function started(name: string, env: NodeJS.ProcessEnv): Promise<ConsoleContext> {
  const clientsDir = join(scratch, name, 'clients')
  clientBox(clientsDir)
  return createConsoleContext({ repoRoot, dataDir: join(scratch, name, 'data'), clientsDir, memory: true, env: { PATH: process.env.PATH, ...env } })
}

/** What the screens are told: `boxIsolation` of GET /api/about. */
async function told(c: ConsoleContext): Promise<unknown> {
  await ensureFirstOwner(c, { email: 'owner@test.local', password: 'a long test passphrase' })
  const { token } = await c.p.accounts.login('owner@test.local', 'a long test passphrase')
  const res = await createConsoleApp(c).request('/api/about', { headers: { authorization: `Bearer ${token}`, 'x-tenant-id': 'demo-shop' } })
  return ((await res.json()) as { boxIsolation?: unknown }).boxIsolation
}

process.env.AP_TEST_SECRET = 'planted-secret'
afterAll(() => {
  setComponentImporter(undefined)
  delete process.env.AP_TEST_SECRET
  rmSync(scratch, { recursive: true, force: true })
})

describe('client boxes of the local console', () => {
  it('says in the log why a box was left out', async () => {
    const lines: string[] = []
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(((l: any) => (lines.push(String(l)), true)) as any)
    const clientsDir = join(scratch, 'refused', 'clients')
    const dir = join(clientsDir, 'demo-shop', 'acme', 'components', 'triggers', 'email')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'component.ts'), "import { defineComponent } from '@ap/core'\nimport { z } from 'zod'\nexport default defineComponent({ kind: 'trigger', name: 'triggers/email', config: z.object({}), input: z.object({}), output: z.object({}), async run() { return {} } })\n")
    const c = await createConsoleContext({ repoRoot, dataDir: join(scratch, 'refused', 'data'), clientsDir, memory: true, env: { PATH: process.env.PATH } })
    write.mockRestore()
    expect(lines.join('')).toContain('platform\'s own library')
    await c.close()
  }, 60_000)

  it('run apart from the server unless that is switched off', async () => {
    const c = await started('default', {})
    const def = c.p.registry.scoped('demo-shop').get('code/fee')!
    expect([def.isolated, def.description]).toEqual([true, 'none'])
    expect(await told(c)).toBe(true)
    await c.close()
  }, 60_000)
  it('run inside the server with a warning when it is switched off', async () => {
    const lines: string[] = []
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(((l: any) => (lines.push(String(l)), true)) as any)
    const c = await started('off', { AP_BOX_ISOLATION: 'off' })
    write.mockRestore()
    const def = c.p.registry.scoped('demo-shop').get('code/fee')!
    expect([def.isolated, def.description]).toEqual([undefined, 'planted-secret'])
    expect(lines.join('')).toContain('box isolation is off')
    expect(await told(c)).toBe(false)
    await c.close()
  }, 60_000)

  /** Whether a box of a project folder is run apart by a console that opens projects (the desktop app). */
  async function inDesktop(name: string, env: NodeJS.ProcessEnv): Promise<boolean> {
    const c = await createConsoleContext({ repoRoot, dataDir: join(scratch, name, 'data'), memory: true, env: { PATH: process.env.PATH, ...env }, projects: { registryFile: join(scratch, name, 'projects.json') } })
    const clients = join(scratch, name, 'clients')
    clientBox(clients)
    const mod = await importComponent(join(clients, 'demo-shop', 'acme', 'components', 'code', 'fee', 'component.ts'))
    await c.close()
    return (mod.default as { isolated?: boolean }).isolated === true
  }

  it('follow the setting in the desktop app too', async () => {
    expect(await inDesktop('desk-on', { AP_BOX_ISOLATION: 'on' })).toBe(true)
    expect(await inDesktop('desk-off', { AP_BOX_ISOLATION: 'off' })).toBe(false)
  }, 120_000)
})
