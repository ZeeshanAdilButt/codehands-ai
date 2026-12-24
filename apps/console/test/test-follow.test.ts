import { describe, expect, it } from 'vitest'
import { POLL_RETRIES, actionFor, afterPollError } from '../web/src/test-follow'

describe('following a test run', () => {
  it('never offers to start a new run while one that started is not known to have ended', () => {
    for (const phase of [{ at: 'running', runId: 'r' }, { at: 'timeout', runId: 'r' }, { at: 'broken', runId: 'r' }] as const) expect(actionFor(phase), phase.at).not.toBe('start')
    expect(actionFor({ at: 'timeout', runId: 'r' })).toBe('wait')
    expect(actionFor({ at: 'broken', runId: 'r' })).toBe('wait')
  })
  it('offers a start when nothing is running: before, after, a refusal, and a start that failed', () => {
    for (const at of ['idle', 'done', 'refused', 'broken'] as const) expect(actionFor({ at }), at).toBe('start')
    for (const at of ['starting', 'running'] as const) expect(actionFor({ at }), at).toBe('busy')
  })
  it('asks again after a failed look, five times, before saying so', () => {
    expect(POLL_RETRIES).toBe(5)
    expect(afterPollError(1)).toBe('retry')
    expect(afterPollError(5)).toBe('retry')
    expect(afterPollError(6)).toBe('give-up')
  })
})
