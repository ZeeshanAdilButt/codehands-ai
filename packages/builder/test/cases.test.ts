import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse } from 'yaml'
import { leaveSpecWithPaths } from './leave-fixture.ts'
import { caseCoverage, checkableCase, checkableCases, endings, renderCases, renderReadme, type ProcessSpec } from '../src/index.ts'

/** Test cases the engine can check, from what the interview wrote. Fixture: the spec of a real Ask AI interview. */
const here = dirname(fileURLToPath(import.meta.url))
const spec = JSON.parse(readFileSync(join(here, 'fixtures', 'leave-requests.spec.json'), 'utf8')) as ProcessSpec
const T = (expect: unknown) => ({ name: 't', input: { body: 'x' }, expect })

describe('checkable test cases', () => {
  it('adds the trigger, reads review answers off the arrows, and works out the status', () => {
    const r = checkableCase(spec, T({ path: ['read_request', 'request_complete', 'check_balance', 'balance_check', 'auto_approve_check', 'manager_review', 'reply_rejected'], text: 'rejected' }))
    expect(r.note).toBeUndefined()
    expect(r.case.answers).toEqual([{ decision: 'rejected' }])
    expect(r.case.expect).toEqual({ status: 'finished', path: ['start', 'read_request', 'request_complete', 'check_balance', 'balance_check', 'auto_approve_check', 'manager_review', 'reply_rejected'], text: 'rejected' })
  })

  it('a path that stops at a review is waiting, whatever the interview said', () => {
    const r = checkableCase(spec, T({ status: 'finished', path: ['start', 'read_request', 'request_complete', 'check_balance', 'balance_check', 'auto_approve_check', 'manager_review'] }))
    expect((r.case.expect as any).status).toBe('waiting')
    expect(r.case.answers).toBeUndefined()
    expect(r.note).toMatch(/said "finished", but its path ends at "Manager approves or rejects", so it expects "waiting"/)
  })

  it('keeps a path the workflow does not have as plain words, with a note naming the gap', () => {
    const r = checkableCase(spec, T({ path: ['read_request', 'check_balance'], text: 'skips the check' }))
    expect(r.case.expect).toBe('skips the check')
    expect(r.note).toMatch(/goes from "Read the leave request" to "Check balance and manager in BambooHR", but there is no arrow/)
    expect(checkableCase(spec, T({ path: ['read_request', 'nope'] })).note).toMatch(/does not have \("nope"\)/)
  })

  it('leaves plain-words expectations as they are', () => {
    expect(checkableCase(spec, T('It is approved.')).case.expect).toBe('It is approved.')
    expect(checkableCase(spec, T({ status: 'waiting', text: 'waits' })).case.expect).toEqual({ status: 'waiting', text: 'waits' })
  })

  it('lists every place a run can end, and which ones the tests reach', () => {
    const ends = [...new Set(endings(spec).map((r) => r[r.length - 1]))].sort()
    expect(ends).toEqual(['ask_details', 'notify_hr', 'reply_approved', 'reply_no_balance', 'reply_rejected'])
    const s = leaveSpecWithPaths()
    const cov = caseCoverage(s, checkableCases(s).cases)
    expect(cov.missing).toEqual(['reply_rejected'])
    expect(renderReadme(s, [], [])).toMatch(/A run can end in 5 places\. Test cases with a path check 4 of them\.\n\nNo test case ends at:\n- Tell the employee it is rejected \(`reply_rejected`\)/)
  })

  it('writes cases.yaml in the shape the blueprint case runner reads', () => {
    const file = parse(renderCases(leaveSpecWithPaths())) as { cases: any[] }
    const unpaid = file.cases.find((c) => c.name.startsWith('Unpaid leave'))
    expect(unpaid.expect.status).toBe('waiting')
    const long = file.cases.find((c) => c.name.startsWith('Long annual leave'))
    expect(long.answers).toEqual([{ decision: 'approved' }])
    expect(long.expect.path[0]).toBe('start')
  })

  it('is deterministic', () => {
    expect(renderCases(leaveSpecWithPaths())).toBe(renderCases(leaveSpecWithPaths()))
  })
})

/** Fixture: a real interview spec whose paths name the exit taken at the review, "clerk_review.approved". */
const invoice = JSON.parse(readFileSync(join(here, 'fixtures', 'invoice-review-exits.spec.json'), 'utf8')) as ProcessSpec
const head = ['start', 'invoices', 'pdf_text', 'read_invoice', 'match_po', 'not_duplicate', 'match_ok']
/** What the run records: the for-each is not a box that runs. */
const ran = head.filter((x) => x !== 'invoices')

describe('paths that name the exit taken', () => {
  it('reads the answer from "review.approved" and keeps only box ids in the path', () => {
    const r = checkableCase(invoice, T({ status: 'finished', path: [...head, 'clerk_review.approved', 'post_bill'] }))
    expect(r.note).toBeUndefined()
    expect(r.case.answers).toEqual([{ decision: 'approved' }])
    expect(r.case.expect).toEqual({ status: 'finished', path: [...ran, 'clerk_review', 'post_bill'] })
  })

  it('a path ending on "review.rejected" with no arrow out finishes after the answer', () => {
    const r = checkableCase(invoice, T({ status: 'finished', path: [...head, 'clerk_review.rejected'] }))
    expect(r.note).toBeUndefined()
    expect(r.case.answers).toEqual([{ decision: 'rejected' }])
    expect(r.case.expect).toEqual({ status: 'finished', path: [...ran, 'clerk_review'] })
  })

  it('uses the exit on a decision to pick the arrow, and refuses an exit the box does not have', () => {
    expect(checkableCase(invoice, T({ path: [...head.slice(0, 5), 'not_duplicate.no', 'tell_duplicate'] })).note).toBeUndefined()
    expect(checkableCase(invoice, T({ path: [...head.slice(0, 5), 'not_duplicate.yes', 'tell_duplicate'] })).note).toMatch(/no arrow between them/)
    expect(checkableCase(invoice, T({ path: [...head, 'clerk_review.maybe'] })).note).toMatch(/through "maybe", which that box does not have/)
  })

  it('counts a review answer with no arrow as a place a run can end, and the generated cases reach all of them', () => {
    const { cases, notes } = checkableCases(invoice)
    expect(notes).toEqual([])
    const cov = caseCoverage(invoice, cases)
    expect(cov.ends.sort()).toEqual(['clerk_review.rejected', 'post_bill', 'tell_duplicate'])
    expect(cov.missing).toEqual([])
    expect(renderReadme(invoice, [], [])).toMatch(/A run can end in 3 places. Test cases with a path check 3 of them./)
  })
})
