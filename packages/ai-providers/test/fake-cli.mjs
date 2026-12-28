// A stand-in for the claude and codex programs. Used only by tests. It records how it was called.
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const record = process.env.FAKE_RECORD
let stdin = ''
// not readFileSync(0): on Linux that throws EAGAIN when the caller has not closed the input yet, and the check then says "did not start"
if (!process.stdin.isTTY) for await (const piece of process.stdin.setEncoding('utf8')) stdin += piece
// the sign-in question before each call is not a call: it is not recorded
const signIn = args.includes('auth') && !args.includes('-p')
// nor is the question which features there are
const features = args[0] === 'features'
if (record && !signIn && !features) appendFileSync(record, JSON.stringify({ args, stdin, cwd: process.cwd(), hasKey: !!process.env.ANTHROPIC_API_KEY }) + '\n')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const delay = Number(process.env.FAKE_DELAY_MS ?? 0)
const mode = process.env.FAKE_MODE // 'claude' or 'codex'
// FAKE_SLOW_SIGN_IN: a computer so busy that the question who is signed in takes long
if ((signIn || args[0] === 'login') && process.env.FAKE_SLOW_SIGN_IN) await sleep(Number(process.env.FAKE_SLOW_SIGN_IN))
if (args.includes('--version')) {
  console.log(mode === 'codex' ? 'codex-cli 9.9.9' : '9.9.9 (Fake Claude)')
} else if (features) {
  // versions before the list do not know the command
  if (!process.env.FAKE_FEATURES) process.exit(2)
  console.log(process.env.FAKE_FEATURES)
} else if (args.includes('--help')) {
  // FAKE_OLD: a version that does not have the options yet
  console.log(process.env.FAKE_OLD ? 'Usage: --json' : 'Usage: --setting-sources --safe-mode --strict-mcp-config --disable-slash-commands --no-session-persistence --json-schema --tools --ignore-user-config --ignore-rules --ephemeral --output-schema --json')
} else if (signIn && process.env.FAKE_KEY_IN_SETTINGS) {
  // a key in the settings file hides the account behind it, unless the settings are left out
  const bare = args[args.indexOf('--setting-sources') + 1] === '' && args.includes('--setting-sources')
  console.log(JSON.stringify(!bare ? { loggedIn: true, authMethod: 'api_key', apiKeySource: 'ANTHROPIC_API_KEY' } : { loggedIn: process.env.FAKE_KEY_IN_SETTINGS === 'with-account', authMethod: process.env.FAKE_KEY_IN_SETTINGS === 'with-account' ? 'claude.ai' : 'none' }))
} else if (signIn) {
  console.log(JSON.stringify({ loggedIn: process.env.FAKE_SIGNED_OUT !== '1', authMethod: process.env.FAKE_API_KEY_SOURCE ? 'api_key' : 'oauth', ...(process.env.FAKE_API_KEY_SOURCE ? { apiKeySource: process.env.FAKE_API_KEY_SOURCE } : {}), configDirectory: '/home/x/.claude' }))
} else if (args[0] === 'login') {
  if (process.env.FAKE_SIGNED_OUT === '1') {
    console.log('Not logged in')
    process.exit(1)
  }
  console.log(process.env.FAKE_CODEX_LOGIN ?? 'Logged in using ChatGPT')
} else if (process.env.FAKE_FAIL === '1') {
  console.error('boom')
  process.exit(3)
} else {
  // a workflow step asks with a schema: the smallest answer that fits it, unless the test says what to answer
  const at = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined)
  const schema = at('--json-schema') ? JSON.parse(at('--json-schema')) : at('--output-schema') ? JSON.parse(readFileSync(at('--output-schema'), 'utf8')) : stdin.includes('JSON schema:\n') ? JSON.parse(stdin.split('JSON schema:\n').pop()) : undefined
  const fill = (s) => (s?.enum ? s.enum[0] : 'const' in (s ?? {}) ? s.const : s?.anyOf ? fill(s.anyOf[0]) : s?.type === 'object' ? Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, fill(v)])) : s?.type === 'array' ? [] : s?.type === 'number' || s?.type === 'integer' ? s.minimum ?? 1 : s?.type === 'boolean' ? true : 'answer of the stand-in')
  const answer = process.env.FAKE_ANSWER ?? (schema ? JSON.stringify(fill(schema)) : 'ok')
  const step = args.includes('--safe-mode') || args.includes('--ignore-user-config')
  if (process.env.FAKE_STARTED) appendFileSync(process.env.FAKE_STARTED, 'start\n')
  if (step && delay) await sleep(delay)
  if (process.env.FAKE_STARTED) appendFileSync(process.env.FAKE_STARTED, 'end\n')
  if (process.env.FAKE_WRITE) writeFileSync(join(process.cwd(), process.env.FAKE_WRITE), 'export const built = true' + String.fromCharCode(10))
  if (args.includes('exec')) {
    const o = args[args.indexOf('-o') + 1]
    // what newer versions print at every start, also when the run then goes well
    if (process.env.FAKE_NOTICE) console.error('WARNING: This thread is configured to ask a human for approval. `codex exec` runs non-interactively and immediately rejects approval requests it receives.\n- To review requests yourself, run this turn from the TUI.\n')
    // newer versions stop at a feature they do not know
    const unknown = process.env.FAKE_FEATURES && args.find((a) => (a.startsWith('features.') && !process.env.FAKE_FEATURES.includes(a.slice(9).split('=')[0] + ' ')) || a.startsWith('tools.view_image'))
    if (unknown) {
      console.error('Error: unknown configuration field `' + unknown.split('=')[0] + '` for -c/--config.')
      process.exit(1)
    }
    if (process.env.FAKE_STDERR) {
      console.error(process.env.FAKE_STDERR)
      process.exit(1)
    }
    if (process.env.FAKE_LOST && args.includes('resume')) {
      console.error('error: session not found')
      process.exit(1)
    }
    if (process.env.FAKE_LIMIT) {
      console.log(JSON.stringify({ type: 'turn.failed', error: { message: process.env.FAKE_LIMIT } }))
      process.exit(1)
    }
    if (process.env.FAKE_TOOL) console.log(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'dir' } }))
    if (process.env.FAKE_HANG) await sleep(60_000)
    writeFileSync(o, answer)
    if (args.includes('--json')) {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-abc' }))
      console.log(JSON.stringify({ type: 'turn.started' }))
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } }))
      console.log(JSON.stringify({ type: 'turn.completed', ...(process.env.FAKE_USAGE ? { usage: JSON.parse(process.env.FAKE_USAGE) } : {}) }))
    } else console.log('codex noise on stdout')
  } else if (args.includes('--safe-mode')) {
    // one question of a workflow step
    const say = (j) => console.log(JSON.stringify(j))
    if (!process.env.FAKE_NO_INIT) say({ type: 'system', subtype: 'init', tools: process.env.FAKE_TOOLS ? JSON.parse(process.env.FAKE_TOOLS) : at('--json-schema') ? ['StructuredOutput'] : [], mcp_servers: [], apiKeySource: process.env.FAKE_INIT_KEY ?? 'none' })
    if (process.env.FAKE_LIMIT) {
      say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Number(process.env.FAKE_RESETS_AT ?? 0) } })
      say({ type: 'result', subtype: 'success', is_error: true, result: process.env.FAKE_LIMIT })
      process.exit(1)
    }
    if (process.env.FAKE_TOOL) say({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'dir' } }] } })
    if (process.env.FAKE_HANG) await sleep(60_000)
    say({ type: 'result', subtype: 'success', is_error: false, result: at('--json-schema') ? '' : answer, ...(at('--json-schema') ? { structured_output: JSON.parse(answer) } : {}), total_cost_usd: 0.5, usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 7 } })
  } else if (args.includes('stream-json')) {
    const resume = args.includes('--resume')
    const sid = args[args.indexOf(resume ? '--resume' : '--session-id') + 1]
    if (resume && process.env.FAKE_LOST) {
      console.log(JSON.stringify({ type: 'result', is_error: true, result: 'No conversation found with session ID: ' + sid, session_id: sid }))
      process.exit(1)
    }
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid }))
    // a slow model: the answer arrives in pieces over FAKE_DELAY_MS, so the screen can be seen working
    const pieces = delay ? 8 : 1
    for (let i = 0; i < pieces; i++) {
      if (delay) await sleep(delay / pieces)
      console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: answer.slice(Math.floor((answer.length * i) / pieces), Math.floor((answer.length * (i + 1)) / pieces)) } } }))
    }
    console.log(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: answer }] } }))
    console.log(JSON.stringify({ type: 'result', is_error: false, result: answer, session_id: sid }))
  } else {
    const spent = { ...(process.env.FAKE_USAGE ? { usage: JSON.parse(process.env.FAKE_USAGE) } : {}), ...(process.env.FAKE_COST ? { total_cost_usd: Number(process.env.FAKE_COST) } : {}) }
    console.log(JSON.stringify({ type: 'result', is_error: !!process.env.FAKE_ERROR, result: process.env.FAKE_ERROR ?? answer, ...spent }))
  }
}
