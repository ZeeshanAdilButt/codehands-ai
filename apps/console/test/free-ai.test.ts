import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'jiffy-free-'))
const env: NodeJS.ProcessEnv = {}
const calls: { url: string; auth: string | null; body: any }[] = []
let tags: unknown = null
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let token: string

const make = (localPrograms: boolean, dataDir: string) => createConsoleContext({
  memory: true, dataDir, clientsDir: join(dataDir, 'clients'), env, localPrograms,
  claude: { command: 'no-such-claude' }, codex: { command: 'no-such-codex' },
  modelFetch: async (url, init) => {
    if (String(url).endsWith('/api/tags')) {
      if (!tags) throw new TypeError('fetch failed')
      return Response.json(tags)
    }
    if (init?.method !== 'POST') return Response.json({ data: [] })
    calls.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) })
    return Response.json({ choices: [{ message: { content: 'hello' } }], usage: { prompt_tokens: 1000, completion_tokens: 1000 } })
  },
})

beforeAll(async () => {
  c = await make(true, dir)
  app = createConsoleApp(c)
  const login = { email: 'owner@test.local', password: 'a long test passphrase' }
  await ensureFirstOwner(c, login)
  token = (await c.p.accounts.login(login.email, login.password)).token
})
afterAll(async () => {
  await c?.close()
  rmSync(dir, { recursive: true, force: true })
})

async function call(path: string, body?: object, method = 'PUT') {
  const r = await app.request(path, {
    method: body ? method : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-tenant-id': c.tenant },
  })
  return { status: r.status, body: await r.json() as any }
}

describe('AI without a paid account', () => {
  it('says that Ollama is not there, and refuses to use it', async () => {
    expect((await call('/api/ai/free')).body).toEqual({ onThisComputer: true, ollama: { running: false, models: [] }, now: null })
    const r = await call('/api/ai/free', { kind: 'ollama', model: 'qwen3:4b' })
    expect(r).toMatchObject({ status: 409, body: { error: expect.stringContaining('Open Ollama') } })
    expect((await call('/api/ai')).body.providers.find((p: any) => p.id === 'compatible').ready).toBe(false)
  })

  it('offers only models that run here, then answers with the picked one at no cost', async () => {
    tags = { models: [{ name: 'qwen3:4b', size: 2_600_000_000 }, { name: 'nomic-embed-text:latest', size: 1 }, { name: 'big:120b-cloud', size: 1 }, { name: 'far:latest', size: 1, remote_host: 'https://ollama.com' }] }
    expect((await call('/api/ai/free')).body.ollama).toEqual({ running: true, models: [{ name: 'qwen3:4b', gb: 2.6 }] })
    expect((await call('/api/ai/free', { kind: 'ollama', model: 'missing' })).body.error).toContain('ollama pull missing')
    expect((await call('/api/ai/free', { kind: 'ollama', model: 'qwen3:4b' })).body.now).toEqual({ kind: 'ollama', model: 'qwen3:4b', baseUrl: 'http://127.0.0.1:11434/v1' })

    const shown = (await call('/api/ai')).body.providers.find((p: any) => p.id === 'compatible')
    expect(shown.ready).toBe(true)
    expect(shown.login).toBeUndefined()
    expect((await call('/api/ai/run-with')).body.models).toContain('qwen3:4b')
    expect((await call('/api/ai/run-with', { model: 'qwen3:4b' })).body.model).toBe('qwen3:4b')
    const a = await c.p.engineDeps.model.generate({ model: 'qwen3:4b', prompt: 'Hi', meta: { tenantId: c.tenant } })
    expect(a).toMatchObject({ provider: 'compatible', text: 'hello', costUsd: 0 })
    expect(calls.at(-1)).toMatchObject({ url: 'http://127.0.0.1:11434/v1/chat/completions', body: { model: 'qwen3:4b' } })
  })

  it('asks before it replaces another saved key, and never shows a key', async () => {
    const gemini = { kind: 'gemini', model: 'gemini-3.8-flash' }
    expect((await call('/api/ai/free', gemini)).status).toBe(400)
    const asked = await call('/api/ai/free', { ...gemini, apiKey: 'free-google-key' })
    expect(asked).toMatchObject({ status: 409, body: { replaces: true } })
    expect((await call('/api/ai/free')).body.now.kind).toBe('ollama')
    const saved = await call('/api/ai/free', { ...gemini, apiKey: 'free-google-key', replace: true })
    expect(saved.body.now).toMatchObject({ kind: 'gemini', model: 'gemini-3.8-flash' })
    expect(JSON.stringify(saved.body)).not.toContain('free-google-key')
    expect(readFileSync(join(dir, 'ai-keys.enc.json'), 'utf8')).not.toContain('free-google-key')
    await c.p.engineDeps.model.generate({ model: 'gemini-3.8-flash', prompt: 'Hi', meta: { tenantId: c.tenant } })
    expect(calls.at(-1)).toMatchObject({ url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', auth: 'Bearer free-google-key' })
    // another model with the key that is already there
    expect((await call('/api/ai/free', { kind: 'gemini', model: 'gemini-other' })).body.now.model).toBe('gemini-other')
  })

  it('keeps a key from the environment, and looks for no local program on a server', async () => {
    env.COMPATIBLE_API_KEY = 'from-environment'
    expect((await call('/api/ai/free', { kind: 'ollama', model: 'qwen3:4b', replace: true })).body.error).toContain('COMPATIBLE_API_KEY')
    delete env.COMPATIBLE_API_KEY
    const other = mkdtempSync(join(tmpdir(), 'jiffy-free-server-'))
    const server = await make(false, other)
    try {
      const { freeAiView, useFreeAi } = await import('../src/free-ai.ts')
      expect(await freeAiView(server, server.modelFetch)).toEqual({ onThisComputer: false, ollama: { running: false, models: [] }, now: null })
      await expect(useFreeAi(server, server.tenant, { kind: 'ollama', model: 'qwen3:4b' }, server.modelFetch)).rejects.toThrow(/only when Code Hands AI runs on it/)
    } finally {
      await server.close()
      rmSync(other, { recursive: true, force: true })
    }
  })
})
