import { describe, expect, it } from 'vitest'
import { checkValue, endOf, expectOf, showValue } from '../web/src/workflow/case-expect.ts'

describe('the form of a test case', () => {
  it('writes back what it read, and keeps what it does not show', () => {
    const was = { status: 'finished', path: ['email', 'read'], outputs: { 'read.po': 'PO-1', 'read.year': '2026', 'read.ok': true, 'read.n': 20 }, other: [1] }
    expect(expectOf(was, endOf(was))).toEqual(was)
    expect(expectOf(null, endOf(null))).toBeNull()
  })
  it('reads the one word that older cases hold as the way it ends', () => {
    expect(endOf('Finished').end).toBe('finished')
    expect(endOf('the desk gets it')).toMatchObject({ end: '', words: 'the desk gets it' })
  })
  it('keeps a text that looks like a number a text', () => {
    for (const v of ['2026', 'true', '', ' a ', 'PO-1', '"x"', 5, null, [1]]) expect(checkValue(showValue(v))).toEqual(v)
  })
})
