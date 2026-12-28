import { describe, expect, it } from 'vitest'
import { startIsLate } from '../web/src/start-ready.ts'

const billing = { version: 'v1', run: null, sample: { id: 'billing' } }
const reading = { loading: true, failed: false }
const done = { loading: false, failed: false }

describe('Run waits for the sample that was chosen', () => {
  it('while the page still has the one before', () => {
    expect(startIsLate({ sample: 'password' }, billing, reading)).toBe(true)
    expect(startIsLate({ sample: 'password' }, { ...billing, sample: { id: 'password' } }, reading)).toBe(false)
  })
  it('and when the new one could not be read', () => {
    expect(startIsLate({ sample: 'password' }, billing, { loading: false, failed: true })).toBe(true)
  })
  it('for another version and an earlier run too', () => {
    expect(startIsLate({ version: 'v2' }, billing, reading)).toBe(true)
    expect(startIsLate({ run: 'r1' }, billing, reading)).toBe(true)
    expect(startIsLate({ run: 'r1' }, { version: 'v1', run: { id: 'r1' }, sample: null }, reading)).toBe(false)
  })
  it('not when nothing was chosen, or when the page is only read again', () => {
    expect(startIsLate({}, billing, reading)).toBe(false)
    expect(startIsLate({ sample: 'billing', version: 'v1' }, billing, reading)).toBe(false)
  })
  it('not for ever when the sample is gone and the server gave the first one', () => {
    expect(startIsLate({ sample: 'deleted' }, billing, done)).toBe(false)
  })
})
