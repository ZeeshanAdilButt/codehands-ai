import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AnthropicApiProvider, ChatApiProvider, ClaudeCliProvider, CodexCliProvider, ProviderError, ScriptedProvider } from '../src/index.ts'

/** What a call used is passed on as the provider reported it. A figure it did not report is left out. */
const fake = join(fileURLToPath(new URL('.', import.meta.url)), 'fake-cli.mjs')
const cli = (mode: string, extra: Record<string, string> = {}) => ({ command: process.execPath, prefixArgs: [fake], model: () => undefined, env: { ...process.env, FAKE_MODE: mode, ...extra } })
const FILES = JSON.stringify({ files: [{ path: 'a.ts', content: 'x' }], notes: 'n' })
let dir: string
let server: Server
let base = ''
let answer = FILES
let usage: object | undefined

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ap-usage-'))
  server = createServer((req, res) => {
    req.resume()
    req.on('end', () => res.end(JSON.stringify({ content: [{ type: 'text', text: answer }], ...(usage ? { usage } : {}) })))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const build = { system: 's', prompt: 'p' }
const caught = async (p: Promise<unknown>) => p.then(() => { throw new Error('did not fail') }, (e) => e as ProviderError)

describe('Claude Code', () => {
  const said = { input_tokens: 10, cache_creation_input_tokens: 200, cache_read_input_tokens: 3000, output_tokens: 40 }

  it('passes on the tokens (cached ones included) and the cost', async () => {
    const env = { FAKE_USAGE: JSON.stringify(said), FAKE_COST: '0.0421' }
    const r = await new ClaudeCliProvider(cli('claude', env)).build({ cwd: dir, ...build })
    expect(r.usage).toEqual({ tokensIn: 3210, tokensOut: 40, costUsd: 0.0421 })
  })
  it('says nothing when the program says nothing', async () => {
    const r = await new ClaudeCliProvider(cli('claude')).build({ cwd: dir, ...build })
    expect(r.usage).toBeUndefined()
  })
  it('keeps the cost of a call that ended in an error', async () => {
    const e = await caught(new ClaudeCliProvider(cli('claude', { FAKE_ERROR: 'ran out of turns', FAKE_COST: '0.2' })).build({ cwd: dir, ...build }))
    expect(e.message).toMatch(/ran out of turns/)
    expect(e.usage).toEqual({ costUsd: 0.2 })
  })
})

describe('Codex', () => {
  it('passes on the tokens of the turn, and no cost', async () => {
    const r = await new CodexCliProvider(cli('codex', { FAKE_USAGE: JSON.stringify({ input_tokens: 900, cached_input_tokens: 500, output_tokens: 70 }), FAKE_ANSWER: 'done' })).build({ cwd: dir, ...build })
    expect([r.text, r.usage]).toEqual(['done', { tokensIn: 900, tokensOut: 70 }])
  })
  it('says nothing when the program says nothing', async () => {
    const r = await new CodexCliProvider(cli('codex')).build({ cwd: dir, ...build })
    expect(r.usage).toBeUndefined()
  })
})

describe('API providers', () => {
  const anthropic = () => new AnthropicApiProvider({ apiKey: () => 'k', model: () => undefined, baseUrl: base })

  it('passes on the tokens of the Anthropic API, also when the answer could not be used', async () => {
    usage = { input_tokens: 11, output_tokens: 22 }
    answer = FILES
    expect((await anthropic().build({ cwd: dir, ...build })).usage).toEqual({ tokensIn: 11, tokensOut: 22 })
    answer = 'no json here'
    expect((await caught(anthropic().build({ cwd: dir, ...build }))).usage).toEqual({ tokensIn: 11, tokensOut: 22 })
    usage = undefined
    answer = FILES
    expect((await anthropic().build({ cwd: dir, ...build })).usage).toBeUndefined()
  })

  it('passes on the tokens of a chat completions API, where 0 stands for "not said"', async () => {
    let said = { tokensIn: 30, tokensOut: 4, costUsd: 0 }
    const p = new ChatApiProvider(
      { id: 'openai', label: 'OpenAI', keyName: 'K', defaultModel: 'm', configuration: async () => ({ apiKey: 'k', baseUrl: base }), generate: async () => ({ text: FILES, ...said }) },
      () => undefined,
    )
    expect((await p.build({ cwd: dir, ...build })).usage).toEqual({ tokensIn: 30, tokensOut: 4 })
    said = { tokensIn: 0, tokensOut: 0, costUsd: 0 }
    expect((await p.build({ cwd: dir, ...build })).usage).toBeUndefined()
  })

  it('lets a script say what a build used', async () => {
    const p = new ScriptedProvider([{ files: [], notes: 'x', usage: { tokensIn: 1, costUsd: 0, tokensOut: 'many' } }])
    expect((await p.build({ cwd: dir, ...build })).usage).toEqual({ tokensIn: 1, costUsd: 0 })
  })
})
