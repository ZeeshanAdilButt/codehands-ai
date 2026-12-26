import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AnthropicApiProvider, SessionLostError, ClaudeCliProvider, CodexCliProvider, ProviderRegistry, ScriptedProvider, SettingsStore,
  applyFileEdits, findChatGptCodex, findVSCodeCodex, insideRoot, parseFileEdits, tryParseJson,
} from '../src/index.ts'

const fake = fileURLToPath(new URL('./fake-cli.mjs', import.meta.url))
let dir: string
let server: Server
let base: string
const seen: { url: string; headers: any; body: any }[] = []
let status = 200

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'ai-prov-'))
  server = createServer((req, res) => {
    let b = ''
    req.on('data', (d) => (b += d))
    req.on('end', () => {
      seen.push({ url: req.url!, headers: req.headers, body: JSON.parse(b || '{}') })
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(status === 200 ? JSON.stringify({ content: [{ type: 'text', text: '{"files":[{"path":"a/b.ts","content":"x"}],"notes":"done"}' }] }) : '{"error":"nope"}')
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(server.address() as any).port}`
})
afterAll(() => {
  server.close()
  rmSync(dir, { recursive: true, force: true })
})

const cli = (mode: string, extra: Record<string, string> = {}) => ({ command: process.execPath, prefixArgs: [fake], env: { ...process.env, FAKE_MODE: mode, ...extra } })

describe('Anthropic API provider (fake HTTP server)', () => {
  it('sends the key, model and prompt, and returns the text', async () => {
    const p = new AnthropicApiProvider({ apiKey: () => 'sk-test-1234', model: () => 'claude-test', baseUrl: base })
    const r = await p.chat({ system: 'sys', prompt: 'hello' })
    expect(r.text).toContain('files')
    const s = seen.at(-1)!
    expect(s.url).toBe('/v1/messages')
    expect(s.headers['x-api-key']).toBe('sk-test-1234')
    expect(s.body).toMatchObject({ model: 'claude-test', system: 'sys', messages: [{ role: 'user', content: 'hello' }] })
  })
  it('marks a long system text as cacheable, since the builder sends the same one on every turn', async () => {
    const p = new AnthropicApiProvider({ apiKey: () => 'k', model: () => 'claude-test', baseUrl: base })
    const system = 'You build workflows. '.repeat(200)
    await p.chat({ system, prompt: 'hello' })
    expect(seen.at(-1)!.body.system).toEqual([{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }])
  })
  it('says plainly when there is no key or the key is refused', async () => {
    const none = new AnthropicApiProvider({ apiKey: () => undefined, model: () => undefined, baseUrl: base })
    expect((await none.check()).ready).toBe(false)
    await expect(none.chat({ system: '', prompt: '' })).rejects.toThrow(/no Anthropic API key/)
    status = 401
    const bad = new AnthropicApiProvider({ apiKey: () => 'k', model: () => undefined, baseUrl: base })
    await expect(bad.chat({ system: '', prompt: '' })).rejects.toThrow(/refused the key/)
    status = 200
  })
  it('build writes the returned files inside the working copy only', async () => {
    const p = new AnthropicApiProvider({ apiKey: () => 'k', model: () => undefined, baseUrl: base })
    const r = await p.build({ cwd: dir, system: 's', prompt: 'p' })
    expect(r.written).toEqual(['a/b.ts'])
    expect(existsSync(join(dir, 'a', 'b.ts'))).toBe(true)
  })
})

describe('Claude Code CLI provider (fake executable)', () => {
  it('reports readiness from --version and auth status', async () => {
    const ok = await new ClaudeCliProvider({ ...cli('claude'), model: () => undefined }).check()
    expect(ok.ready).toBe(true)
    expect(ok.detail).toContain('9.9.9')
    const out = await new ClaudeCliProvider({ ...cli('claude', { FAKE_SIGNED_OUT: '1' }), model: () => undefined }).check()
    expect(out.ready).toBe(false)
    expect(out.detail).toMatch(/not signed in/)
    const missing = await new ClaudeCliProvider({ command: 'definitely-not-installed-xyz', model: () => undefined }).check()
    expect(missing.ready).toBe(false)
    expect(missing.detail).toMatch(/not found/)
  })
  it('chat: prompt on stdin, tools off, json result parsed', async () => {
    const rec = join(dir, 'claude-chat.jsonl')
    const p = new ClaudeCliProvider({ ...cli('claude', { FAKE_RECORD: rec, FAKE_ANSWER: 'hi there' }), model: () => 'opus-x' })
    const r = await p.chat({ system: 'SYS', prompt: 'ASK' })
    expect(r.text).toBe('hi there')
    const call = JSON.parse(readFileSync(rec, 'utf8').trim().split('\n').at(-1)!)
    expect(call.args).toEqual(expect.arrayContaining(['-p', '--output-format', 'json', '--no-session-persistence', '--model', 'opus-x', '--tools', '', '--permission-mode', 'dontAsk']))
    expect(call.stdin).toContain('SYS')
    expect(call.stdin).toContain('ASK')
    expect(call.cwd).not.toBe(dir)
  })
  it('build runs in the working copy with edit tools only', async () => {
    const rec = join(dir, 'claude-build.jsonl')
    const work = mkdtempSync(join(dir, 'w-'))
    const p = new ClaudeCliProvider({ ...cli('claude', { FAKE_RECORD: rec, FAKE_WRITE: 'made.ts' }), model: () => undefined })
    await p.build({ cwd: work, system: 's', prompt: 'p' })
    expect(existsSync(join(work, 'made.ts'))).toBe(true)
    const call = JSON.parse(readFileSync(rec, 'utf8').trim().split('\n').at(-1)!)
    expect(call.args).toEqual(expect.arrayContaining(['--tools', 'Read,Write,Edit,Glob,Grep', '--permission-mode', 'acceptEdits']))
    expect(call.args.join(' ')).not.toContain('bypassPermissions')
  })
  it('turns a failing program into a plain error', async () => {
    const p = new ClaudeCliProvider({ ...cli('claude', { FAKE_FAIL: '1' }), model: () => undefined })
    await expect(p.chat({ system: '', prompt: 'x' })).rejects.toThrow(/Claude Code failed: boom/)
  })
})

describe('Codex CLI provider (fake executable)', () => {
  it('finds the registered Windows extension in a profile with spaces and ignores unrelated or stale binaries', () => {
    const profile = mkdtempSync(join(dir, 'Test User '))
    const extensions = join(profile, '.vscode', 'extensions')
    const index = join(extensions, 'extensions.json')
    const folder = 'openai.chatgpt-26.1215.22330-win32-x64'
    const bin = join(extensions, folder, 'bin', 'windows-x86_64')
    mkdirSync(bin, { recursive: true })
    const register = (relativeLocation: string, id = 'openai.chatgpt') =>
      writeFileSync(index, JSON.stringify([{ identifier: { id }, relativeLocation }]))
    register(folder)
    expect(findVSCodeCodex(profile, 'x64')).toBeUndefined()
    writeFileSync(join(bin, 'codex.exe'), '')
    expect(findVSCodeCodex(profile, 'x64')).toBe(join(bin, 'codex.exe'))
    expect(findVSCodeCodex(profile, 'arm64')).toBeUndefined()
    register(folder, 'other.extension')
    expect(findVSCodeCodex(profile, 'x64')).toBeUndefined()
    register('../extensions/' + folder)
    expect(findVSCodeCodex(profile, 'x64')).toBeUndefined()
    writeFileSync(index, '{')
    expect(findVSCodeCodex(profile, 'x64')).toBeUndefined()
  })
  it('finds the Codex inside the ChatGPT app for Mac, installed for everybody or for one person', () => {
    const [everybody, home] = [join(dir, 'mac', 'Applications'), join(dir, 'mac', 'home')]
    const install = (apps: string) => {
      const bin = join(apps, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin')
      mkdirSync(bin, { recursive: true })
      writeFileSync(join(bin, 'codex'), '')
      return join(bin, 'codex')
    }
    expect(findChatGptCodex(home, everybody)).toBeUndefined()
    const own = install(join(home, 'Applications'))
    expect(findChatGptCodex(home, everybody)).toBe(own)
    const shared = install(everybody)
    expect(findChatGptCodex(home, everybody)).toBe(shared)
    // an environment without a home is not the one of a person, as in the tests: nothing of this computer is used
    expect(findChatGptCodex(undefined, everybody)).toBeUndefined()
  })
  it('lets Codex choose its default for both connection tests and interviews, and trims custom model names', async () => {
    const rec = join(dir, 'codex-model.jsonl')
    let model = 'default '
    const p = new CodexCliProvider({ ...cli('codex', { FAKE_RECORD: rec }), model: () => model })
    await p.chat({ system: '', prompt: 'test' })
    await p.chat({ system: '', prompt: 'question', session: { dir: join(dir, 'iv-default') } })
    model = ' my-model '
    await p.chat({ system: '', prompt: 'custom' })
    const calls = readFileSync(rec, 'utf8').trim().split('\n').map((line) => JSON.parse(line).args)
    expect(calls[0]).not.toContain('-m')
    expect(calls[1]).not.toContain('-m')
    expect(calls[2]).toEqual(expect.arrayContaining(['-m', 'my-model']))
  })
  it('reports readiness from --version and login status', async () => {
    expect((await new CodexCliProvider({ ...cli('codex'), model: () => undefined }).check()).ready).toBe(true)
    const out = await new CodexCliProvider({ ...cli('codex', { FAKE_SIGNED_OUT: '1' }), model: () => undefined }).check()
    expect(out.ready).toBe(false)
  })
  it('never asks for approval, and says why Codex failed instead of the notice it prints at every start', async () => {
    const rec = join(dir, 'codex-notice.jsonl')
    const make = (env: Record<string, string>) => new CodexCliProvider({ ...cli('codex', { FAKE_RECORD: rec, FAKE_NOTICE: '1', ...env }), model: () => undefined })
    const session = { dir: join(dir, 'iv-notice') }
    const ask = { system: '', prompt: 'Q' }
    const good = make({})
    await good.chat(ask)
    await good.chat({ ...ask, session })
    await good.chat({ ...ask, session: { ...session, id: 'thread-abc' } })
    const calls = readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l).args as string[])
    expect(calls).toHaveLength(3)
    for (const args of calls) expect(args[args.indexOf('-c') + 1]).toBe('approval_policy=never')

    const limit = make({ FAKE_LIMIT: "You've hit your usage limit." })
    await expect(limit.chat(ask)).rejects.toThrow("Codex failed: You've hit your usage limit.")
    await expect(limit.chat({ ...ask, session })).rejects.toThrow("Codex failed: You've hit your usage limit.")
    // the word "thread" in the notice is not a lost conversation
    await expect(limit.chat({ ...ask, session: { ...session, id: 'thread-abc' } })).rejects.not.toBeInstanceOf(SessionLostError)
    await expect(make({ FAKE_LIMIT: JSON.stringify({ type: 'error', status: 400, error: { message: 'That model is not supported.' } }) }).chat({ ...ask, session })).rejects.toThrow('Codex failed: That model is not supported.')
    await expect(make({ FAKE_STDERR: 'Error: unknown option' }).chat({ ...ask, session })).rejects.toThrow('Codex failed: Error: unknown option')
  })
  it('chat reads the last message file; build uses the workspace-write sandbox in the working copy', async () => {
    const rec = join(dir, 'codex.jsonl')
    const p = new CodexCliProvider({ ...cli('codex', { FAKE_RECORD: rec, FAKE_ANSWER: 'codex says hi', FAKE_WRITE: 'c.ts' }), model: () => undefined })
    expect((await p.chat({ system: 'S', prompt: 'Q' })).text).toBe('codex says hi')
    const work = mkdtempSync(join(dir, 'w-'))
    await p.build({ cwd: work, system: 'S', prompt: 'Q' })
    expect(existsSync(join(work, 'c.ts'))).toBe(true)
    const lines = readFileSync(rec, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.args.includes('exec'))
    expect(lines[0].args).toEqual(expect.arrayContaining(['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-']))
    expect(lines[1].args).toEqual(expect.arrayContaining(['-s', 'workspace-write', '-C', work]))
    expect(lines[1].stdin).toContain('Q')
  })
})

describe('registry and settings', () => {
  it('remembers the last pick, hides the key, and tests only on request', async () => {
    const settings = new SettingsStore(join(dir, 'settings.json'))
    const reg = new ProviderRegistry({ settings, env: {}, savedAnthropicKey: async () => 'sk-secret-abcd', anthropicBaseUrl: base, claude: cli('claude'), codex: cli('codex') })
    const view = JSON.stringify(settings.publicView({}, 'sk-secret-abcd'))
    expect(view).not.toContain('sk-secret')
    expect(view).toContain('abcd')
    const r = await reg.readiness()
    expect(r.map((x) => [x.id, x.ready])).toEqual([['anthropic', true], ['claude-cli', true], ['codex-cli', true]])
    // Claude Code is on a plan here, and the key would be paid per use
    expect(await reg.defaultPick()).toBe('claude-cli')
    const keyOnly = new ProviderRegistry({ settings: new SettingsStore(join(dir, 'key-only.json')), env: { FAKE_SIGNED_OUT: '1' }, savedAnthropicKey: async () => 'sk-secret-abcd', anthropicBaseUrl: base, claude: { command: process.execPath, prefixArgs: [fake], passEnv: [/^FAKE_/] }, codex: { command: join(dir, 'no-codex') } })
    expect(await keyOnly.defaultPick()).toBe('anthropic')
    reg.remember('codex-cli')
    expect(await reg.defaultPick()).toBe('codex-cli')
    expect(new SettingsStore(join(dir, 'settings.json')).read().lastProvider).toBe('codex-cli')
    expect((await reg.test('claude-cli')).ok).toBe(true)
  })
  it('keeps ANTHROPIC_API_KEY away from Claude Code unless the owner allows it, so the subscription is used', async () => {
    const rec = join(dir, 'env.jsonl')
    const settings = new SettingsStore(join(dir, 's3.json'))
    const env = { ...process.env, FAKE_MODE: 'claude', FAKE_RECORD: rec, ANTHROPIC_API_KEY: 'sk-from-env' }
    const reg = new ProviderRegistry({ settings, env, claude: { command: process.execPath, prefixArgs: [fake], passEnv: [/^FAKE_/] } })
    await reg.get('claude-cli').chat({ system: '', prompt: 'x' })
    settings.update({ claudeUseEnvKey: true })
    await reg.get('claude-cli').chat({ system: '', prompt: 'x' })
    const calls = readFileSync(rec, 'utf8').trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l.trim()))
    expect(calls.map((c) => c.hasKey)).toEqual([false, true])
  })
  it('the environment key wins over the saved one', () => {
    const settings = new SettingsStore(join(dir, 's2.json'))
    expect(settings.publicView({ ANTHROPIC_API_KEY: 'envkey-9999' } as any, 'saved').anthropicKey).toEqual({ source: 'environment', hint: '...9999' })
  })
})

describe('helpers', () => {
  it('refuses paths outside the working copy', () => {
    expect(insideRoot('/w', 'a/b.ts')).toBe(true)
    expect(insideRoot('/w', '../x')).toBe(false)
    expect(insideRoot('/w', 'a/../../x')).toBe(false)
    expect(insideRoot('/w', '/etc/passwd')).toBe(false)
    expect(insideRoot('/w', 'C:\\x')).toBe(false)
    expect(() => applyFileEdits(dir, [{ path: '../evil.ts', content: 'x' }])).toThrow(/outside/)
  })
  it('finds JSON in plain, fenced and chatty answers', () => {
    expect(tryParseJson('{"a":1}')).toEqual({ a: 1 })
    expect(tryParseJson('Sure!\n```json\n{"a":2}\n```')).toEqual({ a: 2 })
    expect(tryParseJson('Here: {"a":3} done')).toEqual({ a: 3 })
    expect(tryParseJson('no json')).toBeUndefined()
    expect(parseFileEdits('{"files":[{"path":"x","content":"y"}]}').files).toHaveLength(1)
  })
  it('scripted provider plays replies in order and writes build files', async () => {
    const s = new ScriptedProvider(['one', { files: [{ path: 'z.ts', content: 'q' }], notes: 'n' }])
    expect((await s.chat({ system: '', prompt: '' })).text).toBe('one')
    const work = mkdtempSync(join(dir, 'w-'))
    expect((await s.build({ cwd: work, system: '', prompt: '' })).written).toEqual(['z.ts'])
  })
})

describe('sessions, progress and login (fake executables)', () => {
  const lines = (f: string) => readFileSync(f, 'utf8').trim().split(String.fromCharCode(10)).map((l) => JSON.parse(l))
  it('claude: the first turn starts a session, the next one resumes it and sends only the new message', async () => {
    const rec = join(dir, 'claude-session.jsonl')
    const p = new ClaudeCliProvider({ ...cli('claude', { FAKE_RECORD: rec, FAKE_ANSWER: 'streamed answer' }), model: () => undefined })
    const seenProgress: string[] = []
    const sdir = join(dir, 'iv-1')
    const a = await p.chat({ system: 'SYS', prompt: 'FULL CONTEXT', session: { dir: sdir }, onProgress: (t) => seenProgress.push(t) })
    expect(a.text).toBe('streamed answer')
    expect(a.resumed).toBe(false)
    expect(a.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(seenProgress[0]).toMatch(/Sending the question/)
    expect(seenProgress.join('|')).toMatch(/started a conversation/)
    expect(seenProgress.at(-1)).toMatch(/finished/)
    const b = await p.chat({ system: '', prompt: 'ONLY THE DELTA', session: { dir: sdir, id: a.sessionId } })
    expect(b.resumed).toBe(true)
    const [first, second] = lines(rec).filter((c) => c.args.includes('stream-json'))
    expect(first.args).toEqual(expect.arrayContaining(['--session-id', a.sessionId, '--verbose', '--include-partial-messages']))
    expect(first.args).not.toContain('--no-session-persistence')
    expect(first.stdin).toContain('FULL CONTEXT')
    expect(second.args).toEqual(expect.arrayContaining(['--resume', a.sessionId]))
    expect(second.stdin).toBe('ONLY THE DELTA')
    expect(second.cwd).toBe(first.cwd)
  })
  it('claude: a session that cannot be resumed is reported as lost, not as a failure', async () => {
    const p = new ClaudeCliProvider({ ...cli('claude', { FAKE_LOST: '1' }), model: () => undefined })
    await expect(p.chat({ system: '', prompt: 'x', session: { dir: join(dir, 'iv-2'), id: 'gone' } })).rejects.toBeInstanceOf(SessionLostError)
  })
  it('codex: the session id comes from the first event, and later turns use exec resume', async () => {
    const rec = join(dir, 'codex-session.jsonl')
    const p = new CodexCliProvider({ ...cli('codex', { FAKE_RECORD: rec, FAKE_ANSWER: 'codex reply' }), model: () => undefined })
    const progress: string[] = []
    const sdir = join(dir, 'iv-3')
    const a = await p.chat({ system: 'S', prompt: 'FULL', session: { dir: sdir }, onProgress: (t) => progress.push(t) })
    expect(a).toMatchObject({ text: 'codex reply', sessionId: 'thread-abc', resumed: false })
    expect(progress.join('|')).toMatch(/Codex is working/)
    const b = await p.chat({ system: '', prompt: 'DELTA', session: { dir: sdir, id: a.sessionId } })
    expect(b.resumed).toBe(true)
    const [one, two] = lines(rec).filter((c) => c.args.includes('exec'))
    expect(one.args).toEqual(expect.arrayContaining(['exec', '-s', 'read-only', '--json']))
    expect(one.args).not.toContain('--ephemeral')
    expect(two.args).toEqual(expect.arrayContaining(['exec', 'resume', '--json', 'thread-abc']))
    expect(two.stdin).toBe('DELTA')
  })
  it('codex: a lost session is reported as lost', async () => {
    const p = new CodexCliProvider({ ...cli('codex', { FAKE_LOST: '1' }), model: () => undefined })
    await expect(p.chat({ system: '', prompt: 'x', session: { dir: join(dir, 'iv-4'), id: 'old' } })).rejects.toBeInstanceOf(SessionLostError)
  })
  it('says which login each program uses and who is billed', async () => {
    const sub = await new ClaudeCliProvider({ ...cli('claude'), model: () => undefined }).check()
    expect(sub.login).toMatchObject({ billing: 'subscription' })
    expect(sub.login!.summary).toMatch(/subscription/)
    // the key is hidden from the program, yet the CLI still reports it: it comes from Claude's own settings
    const keyed = await new ClaudeCliProvider({ ...cli('claude', { FAKE_API_KEY_SOURCE: 'ANTHROPIC_API_KEY', ANTHROPIC_API_KEY: '' }), model: () => undefined }).check()
    expect(keyed.login).toMatchObject({ billing: 'api-key', source: 'ANTHROPIC_API_KEY', summary: 'Billed to your API key, not your subscription.' })
    expect(keyed.login!.howToSwitch).toMatch(/settings.*env.*block|"env" block/)
    // the key is passed in on purpose (the owner ticked the box)
    const passed = await new ClaudeCliProvider({ ...cli('claude', { FAKE_API_KEY_SOURCE: 'ANTHROPIC_API_KEY', ANTHROPIC_API_KEY: 'sk-x' }), model: () => undefined }).check()
    expect(passed.login!.howToSwitch).toMatch(/Untick/)
    expect((await new CodexCliProvider({ ...cli('codex'), model: () => undefined }).check()).login).toMatchObject({ billing: 'subscription', source: 'ChatGPT' })
    const ck = await new CodexCliProvider({ ...cli('codex', { FAKE_CODEX_LOGIN: 'Logged in using an API key' }), model: () => undefined }).check()
    expect(ck.login).toMatchObject({ billing: 'api-key' })
    expect(ck.login!.howToSwitch).toMatch(/codex logout/)
    const api = await new AnthropicApiProvider({ apiKey: () => 'sk-test-9999', model: () => undefined, baseUrl: base }).check()
    expect(api.login?.billing).toBe('api-key')
  })
})
