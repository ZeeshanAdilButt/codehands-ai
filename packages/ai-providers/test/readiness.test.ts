import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AnthropicApiProvider, ChatApiProvider, ClaudeCliProvider, CodexCliProvider, ProviderRegistry, SettingsStore } from '../src/index.ts'

const fake = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url))
let dir: string
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'ai-ready-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const cli = (mode: string, env: NodeJS.ProcessEnv) => ({ command: process.execPath, prefixArgs: [fake], env: () => ({ ...process.env, FAKE_MODE: mode, ...env }), model: () => undefined })

/** The real environment without the cloud switches, so a machine that has one set does not change what the test counts. */
const baseEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CLAUDE_CODE_USE_')))

/** A stand-in for the Messages API: `status` answers every request. */
const service = () => {
  const s = { status: 200, down: false, seen: [] as string[] }
  const fetch = (async (url: any, init?: any) => {
    s.seen.push(`${init?.method ?? 'GET'} ${url}`)
    if (s.down) throw new TypeError('fetch failed')
    return new Response(s.status === 200 ? JSON.stringify({ content: [{ type: 'text', text: 'ok' }], data: [] }) : '{"error":"no"}', { status: s.status })
  }) as typeof globalThis.fetch
  return { s, fetch }
}

describe('an API key that the service refuses', () => {
  it('Anthropic: not ready, asked with the free models list; a network error only says it could not check', async () => {
    const { s, fetch } = service()
    const p = new AnthropicApiProvider({ apiKey: () => 'sk-test-1111', model: () => undefined, fetch })
    expect((await p.check()).ready).toBe(true)
    expect(s.seen).toEqual(['GET https://api.anthropic.com/v1/models'])
    s.status = 401
    const refused = await p.check()
    expect(refused).toMatchObject({ ready: false, refused: true })
    expect(refused.detail).toMatch(/refused.*replace it/i)
    s.down = true
    const offline = await p.check()
    expect(offline.ready).toBe(true)
    expect(offline.detail).toMatch(/could not check/i)
  })

  it('remembers a refused call until the key changes or a call succeeds', async () => {
    const { s, fetch } = service()
    let key = 'sk-test-1111'
    const p = new AnthropicApiProvider({ apiKey: () => key, model: () => undefined, fetch })
    s.status = 403
    await expect(p.chat({ system: '', prompt: 'x' })).rejects.toThrow(/403|refused/)
    s.down = true // the list cannot be asked: what the real call said still counts
    expect((await p.check()).ready).toBe(false)
    key = 'sk-test-2222'
    expect((await p.check()).ready).toBe(true)
    key = 'sk-test-1111'
    s.down = false
    s.status = 200
    await p.chat({ system: '', prompt: 'x' })
    expect((await p.check()).ready).toBe(true)
  })

  it('OpenAI-compatible: refused at the models list, and after a refused call', async () => {
    const { s, fetch } = service()
    let answer: Error | undefined
    const api = {
      id: 'compatible' as const, label: 'Test API', keyName: 'COMPATIBLE_API_KEY', defaultModel: 'm1',
      configuration: async () => ({ apiKey: 'k-1', baseUrl: 'https://example.test/v1', source: 'settings' }),
      generate: async () => {
        if (answer) throw answer
        return { text: 'ok' }
      },
    }
    const p = new ChatApiProvider(api, () => undefined, fetch)
    expect((await p.check()).ready).toBe(true)
    expect(s.seen).toEqual(['GET https://example.test/v1/models'])
    s.status = 404 // a server without a models list is not a refusal
    expect((await p.check()).ready).toBe(true)
    answer = new Error('compatible 401. Check the API key and model access.')
    await expect(p.chat({ system: '', prompt: 'x' })).rejects.toThrow(/401/)
    expect(await p.check()).toMatchObject({ ready: false, refused: true })
    answer = undefined
    await p.chat({ system: '', prompt: 'x' }) // Test still tries, and clears it
    expect((await p.check()).ready).toBe(true)
  })

  it('Claude Code on a key: "key not verified" until a call succeeds, not ready after a refused one until the login changes', async () => {
    const env: NodeJS.ProcessEnv = { FAKE_API_KEY_SOURCE: 'ANTHROPIC_API_KEY', ANTHROPIC_API_KEY: 'sk-x' }
    const p = new ClaudeCliProvider({ ...cli('claude', env), allowKey: () => true })
    expect((await p.check()).detail).toMatch(/key not verified/i)
    env.FAKE_ERROR = 'API Error: 401 {"type":"error","error":{"type":"authentication_error"}}'
    await expect(p.chat({ system: '', prompt: 'x' })).rejects.toThrow(/401/)
    expect(await p.check()).toMatchObject({ ready: false, refused: true })
    env.ANTHROPIC_API_KEY = 'sk-y' // replaced
    expect((await p.check()).ready).toBe(true)
    delete env.FAKE_ERROR
    await p.chat({ system: '', prompt: 'x' })
    expect((await p.check()).detail).not.toMatch(/key not verified/i)
  })

  it('a subscription login keeps what auth status says', async () => {
    const p = new ClaudeCliProvider(cli('claude', {}))
    expect((await p.check()).detail).not.toMatch(/key not verified/i)
  })

  it('Codex on a key says "key not verified" until a call succeeds', async () => {
    const env: NodeJS.ProcessEnv = { FAKE_CODEX_LOGIN: 'Logged in using an API key' }
    const p = new CodexCliProvider(cli('codex', env))
    expect((await p.check()).detail).toMatch(/key not verified/i)
    await p.chat({ system: '', prompt: 'x' })
    expect((await p.check()).detail).not.toMatch(/key not verified/i)
  })

  it('a key refused in a phase with a model of its own is refused in AI settings too, for every kind of provider', async () => {
    const { s, fetch } = service()
    const anthropic = new AnthropicApiProvider({ apiKey: () => 'sk-test-1111', model: () => 'main-model', fetch })
    s.status = 401
    await expect(anthropic.withModel('phase-model').chat({ system: '', prompt: 'x' })).rejects.toThrow(/refused/)
    s.down = true // only the refused call can say it now
    expect(await anthropic.check()).toMatchObject({ ready: false, refused: true })

    const api = {
      id: 'compatible' as const, label: 'compatible', keyName: 'COMPATIBLE_API_KEY', defaultModel: '',
      configuration: async () => ({ apiKey: 'k1', baseUrl: 'https://example.test/v1' }),
      generate: async (): Promise<{ text: string }> => { throw new Error('compatible 401. Check the API key and model access.') },
    }
    const chat = new ChatApiProvider(api, () => 'main-model', fetch)
    await expect(chat.withModel('phase-model').chat({ system: '', prompt: 'x' })).rejects.toThrow(/401/)
    expect(await chat.check()).toMatchObject({ ready: false, refused: true })
  })

  it('the registry forgets its kept answer when a call is refused', async () => {
    const { s, fetch } = service()
    const reg = new ProviderRegistry({ settings: new SettingsStore(join(dir, 'r.json')), env: { ANTHROPIC_API_KEY: 'sk-1' }, anthropicFetch: fetch, claude: { command: 'not-installed-xyz' }, codex: { command: 'not-installed-xyz' } })
    const anthropic = async () => (await reg.readiness()).find((r) => r.id === 'anthropic')!
    expect((await anthropic()).ready).toBe(true)
    s.status = 401
    await reg.test('anthropic')
    expect((await anthropic()).ready).toBe(false)
  })
})

describe('a key in Claude Code itself, with "use the key" off', () => {
  const env = (rec: string): NodeJS.ProcessEnv => ({ FAKE_API_KEY_SOURCE: 'apiKeyHelper', FAKE_RECORD: rec })

  it('is not ready and no call is made, so the key is never billed', async () => {
    const rec = join(dir, 'hidden.jsonl')
    writeFileSync(rec, '')
    const p = new ClaudeCliProvider({ ...cli('claude', env(rec)), allowKey: () => false })
    const r = await p.check()
    expect(r.ready).toBe(false)
    expect(r.detail).toMatch(/apiKeyHelper/)
    expect(r.detail).toMatch(/Let Claude Code use ANTHROPIC_API_KEY/)
    await expect(p.chat({ system: '', prompt: 'x' })).rejects.toThrow(/API key/)
    await expect(p.chat({ system: '', prompt: 'x', session: { dir: join(dir, 'iv') } })).rejects.toThrow(/API key/)
    await expect(p.build({ cwd: dir, system: '', prompt: 'x' })).rejects.toThrow(/API key/)
    expect(readFileSync(rec, 'utf8').split('\n').filter((l) => l.includes('"-p"'))).toEqual([])
  })

  it('makes no call either when Claude Code does not say which account pays', async () => {
    const rec = join(dir, 'unsaid.jsonl')
    const probe = join(dir, 'unsaid.mjs')
    writeFileSync(rec, '')
    writeFileSync(probe, `import { appendFileSync } from 'node:fs'
const a = process.argv.slice(2)
if (a.includes('-p')) { appendFileSync(${JSON.stringify(rec)}, 'called\\n'); console.log(JSON.stringify({ result: 'ok' })) }
else console.log('You are signed in.')
`)
    const p = new ClaudeCliProvider({ command: process.execPath, prefixArgs: [probe], model: () => undefined, allowKey: () => false })
    const r = await p.check()
    expect(r.ready).toBe(false)
    expect(r.detail).toMatch(/did not say which account pays.*claude auth login/)
    await expect(p.chat({ system: '', prompt: 'x' })).rejects.toThrow(/which account pays/)
    await expect(p.build({ cwd: dir, system: '', prompt: 'x' })).rejects.toThrow(/which account pays/)
    expect(readFileSync(rec, 'utf8')).toBe('')
  })

  it('the registry also hides the cloud switches, unless the box is ticked', async () => {
    const rec = join(dir, 'cloud.jsonl')
    const probe = join(dir, 'probe.mjs')
    writeFileSync(probe, `import { appendFileSync } from 'node:fs'
const a = process.argv.slice(2)
if (a.includes('-p')) { appendFileSync(${JSON.stringify(rec)}, JSON.stringify(Object.keys(process.env).filter((k) => k.startsWith('CLAUDE_CODE_USE_'))) + '\\n'); console.log(JSON.stringify({ result: 'ok' })) }
else if (a[0] === 'auth') console.log(JSON.stringify({ loggedIn: true, authMethod: 'oauth' }))
`)
    const settings = new SettingsStore(join(dir, 'cloud.json'))
    const reg = new ProviderRegistry({ settings, env: { ...baseEnv(), CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1' }, claude: { command: process.execPath, prefixArgs: [probe] } })
    await reg.get('claude-cli').chat({ system: '', prompt: 'x' })
    settings.update({ claudeUseEnvKey: true })
    await reg.get('claude-cli').chat({ system: '', prompt: 'x' })
    const seen = readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l).length)
    expect(seen).toEqual([0, 3])
  })
})
