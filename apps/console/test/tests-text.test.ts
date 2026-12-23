import { describe, expect, it } from 'vitest'
import { testSummary } from '../web/src/tests-text.ts'

describe('what the build screen says about the test cases', () => {
  const checks = [
    { name: 'Type check', status: 'pass', detail: 'No type errors.' },
    { name: 'Add up: loads', status: 'pass', detail: 'x' },
    { name: 'Add up: mine', status: 'pass', detail: 'Output matches.', testCase: 'own' },
    { name: 'Add up: empty', status: 'fail', detail: 'Expected 0', testCase: 'ai' },
    { name: 'Add up: in words', status: 'not run', detail: 'The expectation is written in words.', testCase: 'ai' },
    { name: 'Add up: real case "run 1"', status: 'not run', detail: 'It used a database.', testCase: 'real' },
  ] as const

  it('counts test cases only, not the other checks', () => {
    expect(testSummary({ checks: [...checks], extraCases: [{ box: 'Add up', added: 2, problems: [] }] }).counts).toBe('1 passed, 1 failed, 2 not run. 2 written by AI for this build.')
  })

  it('lists what stays untested: cases that did not run and what the AI could not give', () => {
    expect(testSummary({ checks: [...checks], extraCases: [{ box: 'Add up', added: 2, problems: ['No bad input case was added.'] }] }).untested).toEqual([
      'Add up: in words: The expectation is written in words.',
      'Add up: real case "run 1": It used a database.',
      'Add up: No bad input case was added.',
    ])
  })

  it('says nothing for a build saved before cases were counted, and nothing run when there is no case', () => {
    expect(testSummary({ checks: [{ name: 'Type check', status: 'pass', detail: '' }] })).toEqual({ counts: null, untested: [] })
    expect(testSummary({ checks: [], extraCases: [] })).toEqual({ counts: '0 passed, 0 failed, 0 not run.', untested: [] })
  })
})
