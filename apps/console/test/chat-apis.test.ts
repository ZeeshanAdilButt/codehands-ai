import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConsoleApp, createConsoleContext, ensureFirstOwner, type ConsoleContext } from '../src/index.ts'
import { SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'

const dir = mkdtempSync(join(tmpdir(), 'jiffy-chat-'))
const env: NodeJS.ProcessEnv = {}
const requests: { url: string; auth: string | null; body: any }[] = []
let response = 'ok'
let status = 200
let c: ConsoleContext
let app: ReturnType<typeof createConsoleApp>
let token: string

beforeAll(async () => {
  c = await createConsoleContext({
    memory: true, dataDir: dir, clientsDir: join(dir, 'clients'), env,
    modelFetch: async (url, init) => {
      // the free models list that says whether a key is taken
      if (init?.method !== 'POST') return Response.json({ data: [] })
      requests.push({ url: String(url), auth: new Headers(init?.headers).get('authorization'), body: JSON.parse(String(init?.body)) })
      return Response.json({ choices: [{ message: { content: response } }], usage: { prompt_tokens: 15, completion_tokens: 8 } }, { status })
    },
  })
  app = createConsoleApp(c)
  const login = { email: 'owner@test.local', password: 'a long test passphrase' }
  await ensureFirstOwner(c, login)
  token = (await c.p.accounts.login(login.email, login.password)).token
})
afterAll(async () => {
  await c?.close()
  rmSync(dir, { recursive: true, force: true })
})

async function call(path: string, body?: object, method = 'POST') {
  const r = await app.request(path, {
    method: body ? method : 'GET', body: body ? JSON.stringify(body) : undefined,
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-tenant-id': c.tenant },
  })
  return { status: r.status, body: await r.json() as any }
}
const save = (chatApi: object) => call('/api/ai/settings', { chatApi }, 'PUT')

describe('Chat Completions keys shared by the builder and the model gateway', () => {
  it('saves a DeepSeek key in the vault, checks it without a call, runs an interview, builds files and removes access', async () => {
    const key = 'example-deepseek-secret'
    const saved = await save({ id: 'deepseek', apiKey: ' ' + key + ' ' })
    expect(saved.status).toBe(200)
    expect(saved.body.pick).toBe('deepseek')
    expect(JSON.stringify(saved.body)).not.toContain(key)
    expect(readFileSync(join(dir, 'ai-keys.enc.json'), 'utf8')).not.toContain(key)
    expect(requests).toHaveLength(0)
    expect((await call('/api/ai/test', { provider: 'deepseek' })).body.ok).toBe(true)
    expect(requests[0]).toMatchObject({ url: 'https://api.deepseek.com/chat/completions', auth: 'Bearer ' + key, body: { model: 'deepseek-flash' } })
    response = JSON.stringify(SCRIPT_REPLIES[0])
    const first = await call('/api/interviews', { provider: 'deepseek', client: 'Example', text: 'Incoming orders by email', blueprint: 'none' })
    expect(first.body.interview).toMatchObject({ provider: 'deepseek', turn: 1 })
    expect(requests.at(-1)?.body.messages.map((m: any) => m.role)).toEqual(['system', 'user'])
    response = JSON.stringify({ files: [{ path: 'example/test.ts', content: 'export {}' }] })
    const build = await c.providers.get('deepseek').build({ cwd: dir, system: '', prompt: 'build' })
    expect(build.written).toEqual(['example/test.ts'])
    expect(readFileSync(join(dir, 'settings.json'), 'utf8')).not.toContain(key)
    response = '{"result":42}'
    const req = { model: 'deepseek-v4-pro', prompt: 'Read', schema: { type: 'object' }, meta: { tenantId: c.tenant } }
    expect(await c.p.engineDeps.model.generate(req)).toMatchObject({ provider: 'deepseek', tokensIn: 15, json: { result: 42 } })
    expect(requests.at(-1)?.body.response_format).toEqual({ type: 'json_object' })
    expect((await save({ id: 'deepseek', apiKey: null })).body.providers.find((p: any) => p.id === 'deepseek').ready).toBe(false)
    await expect(c.p.engineDeps.model.generate(req)).rejects.toThrow(/No DeepSeek key/)
  })

  it('keeps custom keys bound to an explicit endpoint and routes namespaced workflow models by provider', async () => {
    const api = { id: 'compatible', model: 'gpt-provider/model', apiKey: 'custom-value' }
    for (const baseUrl of ['http://example.test', 'https://name:secret@example.test', 'https://example.test/?token=k', 'file:///test']) {
      expect((await save({ ...api, baseUrl })).status).toBe(400)
    }
    expect((await save({ ...api, baseUrl: 'https://example.test/v1/chat/completions/' })).status).toBe(200)
    expect((await save({ id: api.id, baseUrl: 'https://different.test/v1' })).status).toBe(400)
    expect((await call('/api/ai/last', { provider: api.id }, 'PUT')).status).toBe(200)
    expect((await call('/api/ai')).body.pick).toBe(api.id)
    response = 'hello'
    expect((await call('/api/ai/test', { provider: api.id })).body.ok).toBe(true)
    expect(requests.at(-1)).toMatchObject({ url: 'https://example.test/v1/chat/completions', auth: 'Bearer custom-value', body: { model: api.model } })
    expect((await call('/v1/models/' + encodeURIComponent(api.model), { provider: api.id }, 'PUT')).status).toBe(200)
    const schema = { type: 'object', properties: { greeting: { type: 'string' } }, required: ['greeting'] }
    response = '{"greeting":"hello"}'
    const result = await c.p.engineDeps.model.generate({ model: api.model, prompt: 'Hi', seed: 17, schema, meta: { tenantId: c.tenant } })
    expect(result).toMatchObject({ provider: 'compatible', json: { greeting: 'hello' } })
    expect(requests.at(-1)?.body).toMatchObject({
      temperature: 0, seed: 17, response_format: { type: 'json_schema', json_schema: { strict: true, schema: { ...schema, additionalProperties: false } } },
    })
    expect(requests.at(-1)?.auth).toBe('Bearer custom-value')
    env.COMPATIBLE_API_KEY = 'environment-custom'
    expect((await c.providers.get('compatible').check()).ready).toBe(false)
    delete env.COMPATIBLE_API_KEY
  })

  it('uses an environment key before a stored OpenAI key and never returns a rejected request body', async () => {
    expect((await save({ id: 'openai', apiKey: 'saved-openai', model: 'gpt-4.1-mini' })).status).toBe(200)
    env.OPENAI_API_KEY = 'private-environment-value'
    status = 401
    response = 'Rejected ' + env.OPENAI_API_KEY
    const test = await call('/api/ai/test', { provider: 'openai' })
    expect(test.body).toMatchObject({ ok: false, message: expect.stringContaining('401') })
    expect(JSON.stringify(test)).not.toContain(env.OPENAI_API_KEY)
    expect(requests.at(-1)).toMatchObject({ url: 'https://api.openai.com/v1/chat/completions', auth: 'Bearer private-environment-value' })
    delete env.OPENAI_API_KEY
    status = 200
    response = '   '
    await expect(c.providers.get('openai').chat({ prompt: 'hello', system: '' })).rejects.toThrow(/no answer/)
    expect(requests.at(-1)?.auth).toBe('Bearer saved-openai')
  })
})
