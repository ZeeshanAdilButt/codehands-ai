import { fileURLToPath } from 'node:url'
import type { Exec } from './spawn.ts'

/**
 * A stand-in for the `claude` and `codex` programs: a small node script that reads the prompt, does what a
 * `[fake:...]` tag in it says, and prints events in the shape the real CLIs print. Demos and tests use it so no real
 * agent is ever started. See the header of fake-agent.mjs for the tags.
 */
export const FAKE_AGENT_PATH = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url))

/** Both agents pointed at the fake script, ready for `LocalRunner({ agents })`. */
export const fakeAgents = (): { claude: Exec; codex: Exec } => ({
  claude: { command: process.execPath, prefixArgs: [FAKE_AGENT_PATH] },
  codex: { command: process.execPath, prefixArgs: [FAKE_AGENT_PATH] },
})
