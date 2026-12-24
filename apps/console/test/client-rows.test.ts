import { describe, expect, it } from 'vitest'
import { rows } from '../web/src/client-rows'

describe('data shown to a client as labelled rows', () => {
  it('names each field in words, with yes and no, and an empty value as a dash', () => {
    expect(rows({ orderId: 'A-1', total_amount: 12.5, approved: true, note: null })).toEqual([
      { label: 'Order id', text: 'A-1' }, { label: 'Total amount', text: '12.5' }, { label: 'Approved', text: 'yes' }, { label: 'Note', text: '-' },
    ])
  })

  it('opens one level of a nested object and no more', () => {
    expect(rows({ customer: { name: 'Sample Ltd', address: { city: 'Town' } } })).toEqual([
      { label: 'Customer, name', text: 'Sample Ltd' }, { label: 'Customer, address', text: 'City: Town' },
    ])
  })

  it('never prints JSON: what is too deep to read in a row is left to the full data', () => {
    expect(rows({ batch: { items: [{ index: 0, nodes: { read: { lines: [1] } } }] } })).toEqual([
      { label: 'Batch, items', columns: ['Index', 'Nodes'], table: [['0', 'see the full data']] },
    ])
  })

  it('leaves out the "nodes" wrapper of a result that lists what each step made', () => {
    expect(rows({ nodes: { kind: { label: 'order' } } })).toEqual([{ label: 'Kind, label', text: 'order' }])
  })

  it('shows a list of objects as a small table and a list of values in one line', () => {
    expect(rows({ lines: [{ sku: 'X', qty: 2 }, { sku: 'Y', price: 3 }], tags: ['a', 'b'] })).toEqual([
      { label: 'Lines', columns: ['Sku', 'Qty', 'Price'], table: [['X', '2', '-'], ['Y', '-', '3']] },
      { label: 'Tags', text: 'a, b' },
    ])
  })

  it('copes with data that is not an object', () => {
    expect(rows('all good')).toEqual([{ label: 'Value', text: 'all good' }])
    expect(rows([{ a: 1 }])).toEqual([{ label: 'Items', columns: ['A'], table: [['1']] }])
    expect(rows(null)).toEqual([])
    expect(rows({})).toEqual([])
    expect(rows({ extra: {} })).toEqual([{ label: 'Extra', text: '-' }])
  })
})
