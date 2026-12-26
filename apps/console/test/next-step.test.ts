import { describe, expect, it } from 'vitest'
import { afterAnswer, type PathStep } from '../web/src/run-path.ts'

const step = (id: string, label: string, state: PathStep['state'], port?: string): PathStep => ({ id, label, kind: 'code', state, ...(port ? { port } : {}) })

describe('the step named beside Approve', () => {
  const path = [step('desk', 'Order desk looks at it', 'now'), step('create', 'Create the order', 'next', 'approved'), step('tell', 'Tell the customer', 'next', 'rejected')]
  it('is the one that follows that answer', () => {
    expect(afterAnswer(path, 'approved')).toBe('Create the order')
  })
  it('is left out when nothing follows', () => {
    expect(afterAnswer(path.slice(0, 1), 'approved')).toBeUndefined()
    expect(afterAnswer(undefined, 'approved')).toBeUndefined()
  })
})
