// A stand-in for the `claude` and `codex` command line programs. Demos and tests start THIS file, never the real CLIs.
// It reads the prompt from stdin, does what a tag in the prompt says, and prints events in the shape the real
// CLIs print with `claude -p --output-format stream-json` and `codex exec --json`.
//
// Tags it understands in the prompt:
//   [fake:greeting]      writes farewell.js that returns 'bye' (the change the sample repository's check.js wants)
//   [fake:wrong-first]   writes 'goodbye' on the first try, 'bye' once the prompt says the tests failed last time
//   [fake:always-wrong]  writes 'goodbye' every time
//   [fake:crash]         prints one event, writes to stderr and exits with code 3
//   [fake:hang]          sleeps for a minute (to test the timeout)
//   [fake:noisy]         prints 300 extra events
//   [fake:env]           writes env-seen.json saying which secrets it could see
// With FAKE_AGENT_LOG set it appends what it was started with (arguments, folder, prompt) to that file.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'

const argv = process.argv.slice(2)
const codex = argv[0] === 'exec'
const log = process.env.FAKE_AGENT_LOG

let prompt = ''
for await (const chunk of process.stdin) prompt += chunk

if (log) appendFileSync(log, JSON.stringify({ argv, cwd: process.cwd(), prompt, seen: { github: !!process.env.GITHUB_TOKEN, secret: !!process.env.MY_SECRET_TOKEN, anthropic: !!process.env.ANTHROPIC_API_KEY } }) + '\n')

const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const say = (text) => (codex ? out({ type: 'item.completed', item: { id: 'i' + Math.random(), type: 'agent_message', text } }) : out({ type: 'assistant', message: { content: [{ type: 'text', text }] } }))
const tool = (name, input) => (codex ? out({ type: 'item.completed', item: { type: 'command_execution', command: String(input), exit_code: 0, aggregated_output: 'ok' } }) : (out({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input }] } }), out({ type: 'user', message: { content: [{ type: 'tool_result', content: 'done', is_error: false }] } })))

if (codex) {
  out({ type: 'thread.started', thread_id: 't1' })
  out({ type: 'turn.started' })
} else out({ type: 'system', subtype: 'init', model: 'fake-model' })

const has = (tag) => prompt.includes(`[fake:${tag}]`)
const told = /tests failed on the last try/i.test(prompt)

if (has('hang')) await new Promise((r) => setTimeout(r, 60000))
if (has('crash')) {
  say('starting')
  process.stderr.write('the agent crashed\n')
  process.exit(3)
}
if (has('always-wrong')) writeFileSync('farewell.js', "module.exports = () => 'goodbye'\n")
if (has('noisy')) for (let i = 0; i < 300; i++) say(`thinking ${i}`)

if (has('env')) writeFileSync('env-seen.json', JSON.stringify({ github: !!process.env.GITHUB_TOKEN, secret: !!process.env.MY_SECRET_TOKEN, anthropic: !!process.env.ANTHROPIC_API_KEY }))

say('Looking at the repository.')
tool('Read', 'check.js')
if (has('greeting') || has('wrong-first')) {
  const answer = has('wrong-first') && !told ? 'goodbye' : 'bye'
  writeFileSync('farewell.js', `module.exports = () => '${answer}'\n`)
  tool('Write', 'farewell.js')
}
const final = has('wrong-first') && !told ? 'Added farewell.js (not sure it is right).' : 'Added farewell.js.'
say(final)

if (codex) {
  const i = argv.indexOf('-o')
  if (i >= 0) writeFileSync(argv[i + 1], final + '\n')
  out({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } })
} else out({ type: 'result', subtype: 'success', is_error: false, result: final, num_turns: 3, total_cost_usd: 0.0123 })
void readFileSync
