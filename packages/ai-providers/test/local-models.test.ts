import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPlanLimit, LOCAL_MODELS } from '@ap/core'
import { ClaudeAnswer, ClaudeCliProvider, codexSwitches, codexTool, LocalModels, planLimit, plainMentions, SettingsStore, strictSchema, TurnLine } from '../src/index.ts'

const fake = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url))
const dir = mkdtempSync(join(tmpdir(), 'ai-local-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
let n = 0

const program = { command: process.execPath, prefixArgs: [fake], passEnv: [/^FAKE_/] }
function local(env: Record<string, string> = {}, saved: Parameters<SettingsStore['update']>[0] = {}, statusMs?: number) {
  const settings = new SettingsStore(join(dir, `settings-${++n}.json`))
  settings.update(saved)
  const record = join(dir, `calls-${n}.txt`)
  const m = new LocalModels({ settings, env: { ...process.env, ANTHROPIC_API_KEY: 'sk-not-wanted', CODEX_API_KEY: 'sk-not-wanted', FAKE_RECORD: record, ...env }, claude: program, codex: program, statusMs })
  const calls = () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { args: string[]; stdin: string; cwd: string; hasKey: boolean }) : []).filter((c) => c.args.includes('-p') || c.args[0] === 'exec' && c.args.includes('-o'))
  const [claude, codex] = m.providers
  return { m, claude, codex, calls }
}
const schema = { $schema: 'x', type: 'object', properties: { kind: { type: 'string', enum: ['order', 'other'] } }, required: ['kind'] }
const ask = { system: 'Sort the "email".\nOne word.', prompt: 'Hello @C:/secret.txt from anna@acme.example', schema }
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1]

describe('Claude Code as the model of a workflow step', () => {
  it('asks one question with no tools, settings, instructions, servers or session, in an empty folder', async () => {
    const { claude, calls } = local()
    const r = await claude.generate({ model: LOCAL_MODELS.claude, ...ask })
    expect(r).toMatchObject({ json: { kind: 'order' }, model: 'local/claude-code', tokensIn: 15, tokensOut: 7, cachedTokens: 5, costUsd: 0, billing: 'plan' })
    const [c] = calls()
    expect(after(c!.args, '--tools')).toBe('')
    expect(after(c!.args, '--setting-sources')).toBe('')
    for (const f of ['--safe-mode', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence']) expect(c!.args).toContain(f)
    expect(c!.args.join(' ')).not.toMatch(/--bare|Sort the/)
    expect(JSON.parse(after(c!.args, '--json-schema')!)).not.toHaveProperty('$schema')
    // the path in the email is not a file to open, and the address stays an address
    expect(c!.stdin).toBe('Hello @ C:/secret.txt from anna@acme.example')
    expect(c!.hasKey).toBe(false)
    expect(basename(c!.cwd)).toBe('empty')
    // the folder of the call is gone afterwards
    expect(existsSync(dirname(c!.cwd))).toBe(false)
  })

  it.each([
    ['tools', { FAKE_TOOLS: '["Bash"]' }, /started with tools/],
    ['a tool call', { FAKE_TOOL: '1' }, /tried to use a tool/],
    ['an API key', { FAKE_INIT_KEY: 'ANTHROPIC_API_KEY' }, /billed to an API key/],
    ['no word about how it was started', { FAKE_NO_INIT: '1' }, /did not say/],
  ])('throws the answer away on %s', async (_, env, why) => {
    await expect(local(env).claude.generate({ model: LOCAL_MODELS.claude, ...ask })).rejects.toMatchObject({ noRetry: true, message: expect.stringMatching(why) })
  })

  it('uses the account behind a key in the settings file, and never the key unless the owner allowed it', async () => {
    expect((await local({ FAKE_KEY_IN_SETTINGS: 'with-account' }).m.readiness())[0]).toMatchObject({ found: true, ready: true })
    const only = local({ FAKE_KEY_IN_SETTINGS: 'key-only' })
    expect((await only.m.readiness())[0]).toMatchObject({ ready: false, say: expect.stringMatching(/claude auth login/) })
    await expect(only.claude.generate({ model: LOCAL_MODELS.claude, ...ask })).rejects.toThrow(/claude auth login/)
    expect(only.calls()).toEqual([])
    const allowed = local({ FAKE_KEY_IN_SETTINGS: 'key-only', FAKE_INIT_KEY: 'ANTHROPIC_API_KEY' }, { claudeUseEnvKey: true })
    expect((await allowed.m.readiness())[0]).toMatchObject({ ready: true, paidByKey: true })
    // a key costs money, so the figure is kept and it is not called a plan
    const r = await allowed.claude.generate({ model: LOCAL_MODELS.claude, ...ask })
    expect(r.costUsd).toBe(0.5)
    expect(r.billing).toBeUndefined()
  })
})

describe('a file for Claude Code', () => {
  it('goes along with the question, to the small model, still without tools', async () => {
    const { claude, calls } = local({}, { claudeModel: 'opus' })
    const data = new TextEncoder().encode('%PDF-1.4')
    expect(await claude.generate({ model: LOCAL_MODELS.claude, ...ask, files: [{ ref: 'x', filename: 'a.pdf', data }] })).toMatchObject({ json: { kind: 'order' } })
    const { args, stdin } = calls()[0]!
    expect([after(args, '--input-format'), after(args, '--model'), after(args, '--tools')]).toEqual(['stream-json', 'haiku', ''])
    expect(JSON.parse(stdin).message.content).toEqual([
      { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from(data).toString('base64') } },
      { type: 'text', text: 'Hello @ C:/secret.txt from anna@acme.example' },
    ])
  })
})

describe('Codex as the model of a workflow step', () => {
  it('runs read only, without the settings and rules of the person, and with everything it could act with off', async () => {
    const { codex, calls } = local()
    const r = await codex.generate({ model: LOCAL_MODELS.codex, ...ask })
    expect(r).toMatchObject({ json: { kind: 'order' }, model: 'local/codex', costUsd: 0, billing: 'plan' })
    const { args } = calls()[0]!
    expect(after(args, '-s')).toBe('read-only')
    for (const f of ['--ephemeral', '--ignore-user-config', '--ignore-rules', 'features.shell_tool=false', 'web_search=disabled', 'project_doc_max_bytes=0']) expect(args).toContain(f)
    expect(args).toContain(`developer_instructions=${JSON.stringify(ask.system)}`)
    expect(args).toContain('--output-schema')
  })

  it('sends a newer Codex only the features it has, because it stops at one it does not know', async () => {
    const list = ['shell_tool                 stable             true', 'view_image                 stable             true', 'code_mode                  under development  false', 'something_new              stable             true'].join('\n')
    const { codex, calls } = local({ FAKE_FEATURES: list })
    expect(await codex.generate({ model: LOCAL_MODELS.codex, ...ask })).toMatchObject({ json: { kind: 'order' } })
    const { args } = calls()[0]!
    expect(args.filter((a: string) => /^(features|tools)\./.test(a)).sort()).toEqual(['features.code_mode=false', 'features.shell_tool=false', 'features.view_image=false'])
    // an older one has no list: every name is sent, and pictures are switched off the old way
    expect(codexSwitches('')).toEqual(expect.arrayContaining(['features.shell_tool=false', 'features.view_image_tool=false', 'tools.view_image=false']))
    expect(codexSwitches('shell_tool  stable  true')).toEqual(['-c', 'features.shell_tool=false', '-c', 'tools.view_image=false'])
  })

  it('ends the program and throws the answer away when it starts a command', async () => {
    const at = Date.now()
    await expect(local({ FAKE_TOOL: '1', FAKE_HANG: '1' }).codex.generate({ model: LOCAL_MODELS.codex, ...ask })).rejects.toThrow(/command_execution/)
    expect(Date.now() - at).toBeLessThan(50_000)
    expect(codexTool('{"type":"item.completed","item":{"type":"reasoning"}}')).toBeUndefined()
    expect(codexTool('{"type":"item.started","item":{"type":"mcp_tool_call"}}')).toBe('mcp_tool_call')
    expect(codexTool('{"type":"item.started","item":{}}')).toBe('something unknown')
  }, 60_000)

  it('is refused when it is signed in with an API key', async () => {
    const { m, codex, calls } = local({ FAKE_CODEX_LOGIN: 'Logged in using an API key - sk-***' })
    expect((await m.readiness())[1]).toMatchObject({ ready: false, say: expect.stringMatching(/codex logout/) })
    await expect(codex.generate({ model: LOCAL_MODELS.codex, ...ask })).rejects.toThrow(/Sign in with ChatGPT/)
    expect(calls()).toEqual([])
  })
})

describe('the limit of a plan', () => {
  it('is said in plain words with the time it ends, and is not asked again straight away', async () => {
    const resets = Math.floor(Date.now() / 1000) + 7200
    const { claude, calls } = local({ FAKE_LIMIT: "You've hit your session limit", FAKE_RESETS_AT: String(resets) })
    for (let i = 0; i < 2; i++) {
      const e = await claude.generate({ model: LOCAL_MODELS.claude, ...ask }).catch((x) => x)
      expect(isPlanLimit(e)).toBe(true)
      expect(e.message).toMatch(/^The limit of your Claude plan is reached\. It starts again on /)
      expect(e.resetsAt.getTime()).toBe(resets * 1000)
    }
    expect(calls()).toHaveLength(1)
  })

  it('takes the time out of the words when there is no other', async () => {
    const e = await local({ FAKE_LIMIT: "You've hit your usage limit. Try again at 5:10 PM." }).codex.generate({ model: LOCAL_MODELS.codex, ...ask }).catch((x) => x)
    expect(isPlanLimit(e)).toBe(true)
    expect(e.message).toBe('The limit of your ChatGPT plan is reached. Try again at 5:10 PM.')
    expect(planLimit('Claude plan', 'limit reached, resets 5pm (Europe/Berlin)').message).toContain('It resets 5pm (Europe/Berlin).')
    expect(planLimit('Claude plan', 'limit').message).toContain('Try again later')
  })
})

describe('waiting in line', () => {
  it('lets a few go at once, the others in order, and lets one that gives up leave', async () => {
    const line = new TurnLine(() => 2)
    const order: string[] = []
    const a = await line.turn()
    const b = await line.turn()
    const stop = new AbortController()
    const c = line.turn(stop.signal).then(() => order.push('c'), () => order.push('c left'))
    const d = line.turn().then((done) => (order.push('d'), done))
    const e = line.turn().then((done) => (order.push('e'), done))
    await Promise.resolve()
    expect(order).toEqual([])
    stop.abort()
    await c
    a()
    a() // giving a turn back twice frees one place
    await d
    expect(order).toEqual(['c left', 'd'])
    b()
    await e
    expect(order).toEqual(['c left', 'd', 'e'])
  })

  it('a stopped run ends the program and leaves nothing behind', async () => {
    const before = readdirSync(tmpdir()).filter((f) => f.startsWith('codehands-step-')).length
    await expect(local({ FAKE_HANG: '1' }).claude.generate({ model: LOCAL_MODELS.claude, prompt: 'x', signal: AbortSignal.timeout(2000) })).rejects.toThrow()
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith('codehands-step-')).length).toBe(before)
  }, 30_000)
})

describe('a computer too busy to say who is signed in', () => {
  it.each(['claude', 'codex'] as const)('%s: says so, and does not call the account signed out', async (which) => {
    const l = local({ FAKE_SLOW_SIGN_IN: '20000', FAKE_MODE: which }, {}, 1500)
    await expect(l[which].generate({ model: LOCAL_MODELS[which], ...ask })).rejects.toThrow(/^(Claude Code|Codex) did not answer in time/)
    expect(l.calls()).toEqual([])
  })
  it('waits for a slow answer that still comes', async () => {
    const r = await local({ FAKE_SLOW_SIGN_IN: '1500' }).claude.generate({ model: LOCAL_MODELS.claude, ...ask })
    expect(r.json).toEqual({ kind: 'order' })
  })
  it('still names an account that is signed out', async () => {
    await expect(local({ FAKE_SIGNED_OUT: '1' }).claude.generate({ model: LOCAL_MODELS.claude, ...ask })).rejects.toThrow(/not signed in with a Claude account/)
  })
})

describe('small parts', () => {
  it('leaves names and addresses alone and breaks every path after an @', () => {
    expect(plainMentions('@anna a@b.example (@~/k) @"a b" @./x @scope/pkg')).toBe('@anna a@b.example (@ ~/k) @ "a b" @ ./x @ scope/pkg')
  })

  it('hands Codex a schema only when it keeps its meaning', () => {
    expect(strictSchema(schema)).toEqual({ type: 'object', properties: schema.properties, required: ['kind'], additionalProperties: false })
    // a field that may be missing, a map and a choice of shapes are asked for in words
    expect(strictSchema({ type: 'object', properties: { a: { type: 'string' } } })).toBeUndefined()
    expect(strictSchema({ type: 'object', additionalProperties: { type: 'string' } })).toBeUndefined()
    expect(strictSchema({ type: 'object', properties: { a: { oneOf: [] } }, required: ['a'] })).toBeUndefined()
  })

  it('does not take a result without a start', () => {
    const a = new ClaudeAnswer(false)
    a.eat('not json')
    a.eat('{"type":"result","result":"x"}')
    expect(a.problem).toMatch(/did not say/)
  })

  it('says which version is too old', async () => {
    for (const p of await local({ FAKE_OLD: '1' }).m.readiness()) expect(p).toMatchObject({ ready: false, say: expect.stringMatching(/too old/) })
  })

  it('Ask AI uses the account behind the key too, and leaves the settings file out of those calls', async () => {
    const record = join(dir, 'chat.txt')
    const p = new ClaudeCliProvider({ command: process.execPath, prefixArgs: [fake], model: () => undefined, env: () => ({ ...process.env, FAKE_KEY_IN_SETTINGS: 'with-account', FAKE_RECORD: record }) })
    expect(await p.check()).toMatchObject({ ready: true, login: { billing: 'subscription' } })
    await p.chat({ system: 's', prompt: 'hi' })
    const call = JSON.parse(readFileSync(record, 'utf8').trim().split('\n').pop()!) as { args: string[] }
    expect(call.args.slice(0, 3)).toEqual(['--setting-sources', '', '-p'])
  })
})
