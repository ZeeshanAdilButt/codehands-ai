/** What the Run a test card offers while it follows a run. Pressing Run twice would pay for the same test twice. */
export const POLL_RETRIES = 5
export const POLL_RETRY_MS = 2000

export interface FollowPhase { at: 'idle' | 'starting' | 'running' | 'done' | 'refused' | 'timeout' | 'broken'; runId?: string }

/** `wait` follows the run that already started; `start` makes a new one. */
export const actionFor = (phase: FollowPhase): 'start' | 'wait' | 'busy' => (phase.at === 'starting' || phase.at === 'running' ? 'busy' : phase.runId ? 'wait' : 'start')

export const afterPollError = (failures: number): 'retry' | 'give-up' => (failures <= POLL_RETRIES ? 'retry' : 'give-up')
