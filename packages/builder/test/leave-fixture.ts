import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ProcessSpec } from '../src/index.ts'

/** The spec a real Ask AI interview wrote for leave requests (expectations in plain words, as it wrote them). */
export const leaveSpec = (): ProcessSpec => JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'leave-requests.spec.json'), 'utf8'))

/** The same spec, with the expectations the interview now writes: a path for each test. */
export const leaveSpecWithPaths = (): ProcessSpec => {
  const s = leaveSpec()
  const paths: Record<string, string[]> = {
    'Short annual leave': ['read_request', 'request_complete', 'check_balance', 'balance_check', 'auto_approve_check', 'record_leave', 'reply_approved'],
    'Unpaid leave': ['read_request', 'request_complete', 'check_balance', 'balance_check', 'auto_approve_check', 'manager_review'],
    'Long annual leave': ['read_request', 'request_complete', 'check_balance', 'balance_check', 'auto_approve_check', 'manager_review', 'record_leave', 'reply_approved'],
    'Missing dates': ['read_request', 'request_complete', 'ask_details'],
    'BambooHR down': ['read_request', 'request_complete', 'check_balance', 'notify_hr'],
    'Not enough balance': ['read_request', 'request_complete', 'check_balance', 'balance_check', 'reply_no_balance'],
  }
  s.tests = s.tests.map((t) => {
    const k = Object.keys(paths).find((p) => t.name.startsWith(p))
    return k ? { ...t, expect: { status: 'finished', path: paths[k], text: String(t.expect) } } : t
  })
  return s
}

