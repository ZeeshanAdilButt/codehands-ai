import { describe, expect, it } from 'vitest'
import { cellText, dataLink, touchLines, touchWords, type Touch } from '../web/src/data-view'

const touch = (o: Partial<Touch> = {}): Touch => ({ step: 'check', visit: 1, system: 'erp', table: 'products', op: 'read', rows: 1, id: null, outcome: 'done', practice: true, ...o })

describe('what a step read and wrote', () => {
  it('is one line per table, with what was written first', () => {
    const lines = touchLines([touch(), touch(), touch({ step: 'other' }), touch({ table: 'orders', op: 'write', id: 'SO-1001', rows: null })], 'check')
    expect(lines.map((l) => [touchWords(l), l.table])).toEqual([['Wrote SO-1001 to', 'orders'], ['Read 2 rows from', 'products']])
  })
  it('never says that something was written when it was not', () => {
    const words = (o: Partial<Touch>) => touchWords({ ...touch({ op: 'write', ...o }), times: 1 })
    expect(words({ outcome: 'not_sent' })).toBe('Would write to')
    expect(words({ outcome: 'failed' })).toBe('Could not write to')
    expect(words({ outcome: 'recorded' })).toContain('not again')
  })
  it('links a table and shows a value in a cell', () => {
    expect(dataLink('erp-api', 'orders')).toBe('#/data?system=erp-api&table=orders')
    expect(dataLink(null, 'orders')).toBe('#/data?table=orders')
    expect([cellText(null), cellText(['a', 'b']), cellText([{ a: 1 }]), cellText({ id: 'C-1', x: {} }), cellText(false)]).toEqual(['-', 'a, b', '1 item', 'id C-1', 'no'])
  })
})
