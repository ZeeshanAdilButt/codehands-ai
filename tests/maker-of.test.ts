import { describe, expect, it } from 'vitest'
import { makerOf } from '@ap/core'

const step = (node_id: string, output: unknown) => ({ node_id, output })

describe('the step that gave a field its value', () => {
  it('is the one that chose it, not one that handed it on', () => {
    expect(makerOf([step('draft', { category: 'billing', reply: 'Hello' }), step('triage', { category: 'billing' })], 'category')?.node_id).toBe('triage')
  })
  it('is the last one that changed it', () => {
    expect(makerOf([step('draft', { category: 'other' }), step('triage', { category: 'billing' })], 'category')?.node_id).toBe('draft')
  })
  it('stays with the last item of a step that ran several times', () => {
    const last = step('read', { qty: 5, line: 2 })
    expect(makerOf([last, step('read', { qty: 5, line: 1 })], 'qty')).toBe(last)
  })
  it('is nobody when no step gave the field', () => {
    expect(makerOf([step('read', { qty: 5 })], 'price')).toBeUndefined()
  })
})
