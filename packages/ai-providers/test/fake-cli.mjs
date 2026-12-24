// A stand-in for the claude and codex programs. Used only by tests. It records how it was called.
import { appendFileSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
const record = process.env.FAKE_RECORD
let stdin = ''
if (!process.stdin.isTTY) stdin = readFileSync(0, 'utf8')
// the sign-in question before each call is not a call: it is not recorded
if (record && args[0] !== 'auth') appendFileSync(record, JSON.stringify({ args, stdin, cwd: process.cwd(), hasKey: !!process.env.ANTHROPIC_API_KEY }) + '\n')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const delay = Number(process.env.FAKE_DELAY_MS ?? 0)
const mode = process.env.FAKE_MODE // 'claude' or 'codex'
if (args.includes('--version')) {
  console.log(mode === 'codex' ? 'codex-cli 9.9.9' : '9.9.9 (Fake Claude)')
} else if (args[0] === 'auth') {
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
  const answer = process.env.FAKE_ANSWER ?? 'ok'
  if (process.env.FAKE_WRITE) writeFileSync(join(process.cwd(), process.env.FAKE_WRITE), 'export const built = true' + String.fromCharCode(10))
  if (args.includes('exec')) {
    const o = args[args.indexOf('-o') + 1]
    if (process.env.FAKE_LOST && args.includes('resume')) {
      console.error('error: session not found')
      process.exit(1)
    }
    writeFileSync(o, answer)
    if (args.includes('--json')) {
      console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-abc' }))
      console.log(JSON.stringify({ type: 'turn.started' }))
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: answer } }))
      console.log(JSON.stringify({ type: 'turn.completed', ...(process.env.FAKE_USAGE ? { usage: JSON.parse(process.env.FAKE_USAGE) } : {}) }))
    } else console.log('codex noise on stdout')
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
