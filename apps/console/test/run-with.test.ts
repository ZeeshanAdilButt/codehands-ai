import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SettingsStore } from '@ap/ai-providers'
import { LOCAL_MODELS } from '@ap/core'
import { chosenModel, createConsoleApp, createConsoleContext, ensureFirstOwner, onOwnComputer, type ConsoleContext } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'jiffy-run-with-'))
const fake = join(import.meta.dirname, '../../../packages/ai-providers/test/fake-cli.mjs')
const program = { command: process.execPath, prefixArgs: [fake], passEnv: [/^FAKE_/] }
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const open = async (name: string, o: { localPrograms?: boolean }) => {
  const c = await createConsoleContext({ memory: true, dataDir: join(scratch, name), clientsDir: join(scratch, `${name}-clients`), env: { ...process.env, ANTHROPIC_API_KEY: '', FAKE_KEY_IN_SETTINGS: 'key-only' }, claude: program, codex: program, ...o })
  const owner = await ensureFirstOwner(c)
  const app = createConsoleApp(c)
  const { token } = await c.p.accounts.login(owner.email, owner.password!)
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-tenant-id': c.tenant }, body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, body: (await res.json()) as any }
  }
  return { c, call }
}

describe('whose computer it is', () => {
  it('is only the owner\'s own when nothing says that others reach it', () => {
    expect(onOwnComputer({}, false)).toBe(true)
    expect(onOwnComputer({ AP_CONSOLE_URL: 'http://127.0.0.1:8788', AP_PUBLIC_URL: 'http://localhost:8787' }, false)).toBe(true)
    expect(onOwnComputer({}, true)).toBe(false)
    for (const env of [{ AP_CONSOLE_URL: 'https://app.example' }, { AP_PUBLIC_URL: 'https://api.example' }, { AP_PUBLIC_URL: 'not a url' }, { AP_GUEST_LOGIN: '1' }, { KUBERNETES_SERVICE_HOST: '10.0.0.1' }]) expect(onOwnComputer(env, false), JSON.stringify(env)).toBe(false)
  })

  it('a saved choice of a program counts for nothing elsewhere', () => {
    const s = new SettingsStore(join(scratch, 's.json'))
    s.update({ runWith: { a: LOCAL_MODELS.codex, b: 'practice', c: 'some-model', '*': LOCAL_MODELS.claude } })
    expect(['a', 'b', 'c', 'd'].map((t) => chosenModel(s, t, true))).toEqual([LOCAL_MODELS.codex, undefined, 'some-model', LOCAL_MODELS.claude])
    expect(['a', 'b', 'c', 'd'].map((t) => chosenModel(s, t, false))).toEqual([undefined, undefined, 'some-model', undefined])
  })
})

describe('"Run workflows with"', () => {
  let x: { c: ConsoleContext; call: (m: string, p: string, b?: unknown) => Promise<{ status: number; body: any }> }
  beforeAll(async () => {
    x = await open('own', { localPrograms: true })
  }, 120_000)
  afterAll(() => x?.c.close())

  it('offers the program that is signed in with a plan and says what to do about the other', async () => {
    const { body } = await x.call('GET', '/api/ai/run-with?offer=1')
    expect(body).toMatchObject({ model: null, chosen: false, live: [{ workflow: 'order-intake', model: null }] })
    expect(body.programs).toMatchObject([{ model: LOCAL_MODELS.claude, ready: false, say: expect.stringMatching(/claude auth login/) }, { model: LOCAL_MODELS.codex, ready: true }])
    expect(await x.call('PUT', '/api/ai/run-with', { model: LOCAL_MODELS.claude })).toMatchObject({ status: 409, body: { error: expect.stringMatching(/claude auth login/) } })
    expect((await x.call('PUT', '/api/ai/run-with', { model: 'no-such-model' })).status).toBe(409)
    expect(x.c.settings.read().runWith).toBeUndefined()
  }, 60_000)

  it('keeps what is live until the owner says so, and asks Home nothing more once a choice was made', async () => {
    const chosen = await x.call('PUT', '/api/ai/run-with', { model: LOCAL_MODELS.codex })
    expect(chosen.body).toMatchObject({ model: LOCAL_MODELS.codex, chosen: true, live: [{ workflow: 'order-intake', model: null }] })
    expect((await x.call('PUT', '/api/ai/run-with', { model: LOCAL_MODELS.codex, live: true })).body).toMatchObject({ moved: ['order-intake'], failed: [], live: [{ model: LOCAL_MODELS.codex }] })
    expect((await x.call('GET', '/api/ai/run-with?offer=1')).body).toMatchObject({ chosen: true, programs: [] })
    expect((await x.call('PUT', '/api/ai/run-with', { model: null })).body).toMatchObject({ model: null, chosen: true, live: [{ model: LOCAL_MODELS.codex }] })
  }, 60_000)

  it('lets one step name a program of its own, and the other steps keep theirs', async () => {
    expect((await x.call('GET', '/api/ai/run-with?offer=1')).body.local).toEqual([LOCAL_MODELS.claude, LOCAL_MODELS.codex])
    const { body } = await x.call('GET', '/api/workflows/order-intake/playground')
    expect(body.models).toEqual(expect.arrayContaining([LOCAL_MODELS.claude, LOCAL_MODELS.codex, 'fake-fast']))
    const step = body.steps.find((s: any) => s.model).id
    const run = (model: string) => x.call('POST', '/api/workflows/order-intake/playground/run', { sample: body.sample.id, models: { [step]: model } })
    expect((await run('local/nothing')).status).toBe(400)
    expect((await run(LOCAL_MODELS.codex)).status).toBe(202)
  }, 60_000)

  it('has no programs unless the console was started for the person at this computer', async () => {
    const y = await open('served', {})
    try {
      expect(y.c.local).toBeUndefined()
      expect((await y.call('GET', '/api/ai/run-with')).body).toMatchObject({ programs: [], local: [] })
      expect((await y.call('PUT', '/api/ai/run-with', { model: LOCAL_MODELS.codex })).status).toBe(409)
    } finally {
      await y.c.close()
    }
  }, 120_000)
})
