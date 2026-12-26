import { describe, expect, it } from 'vitest'
import { askAndWhy, correctionsOf, groupsOf, isChoice, isQuote, keyOf, originalOf, piecesOf, readings, rowKey, spotsIn, titleOf } from '../web/src/review-fields.ts'

const found = (text: string, value: unknown) => spotsIn(text, value).map(([a, b]) => text.slice(a, b))

describe('where a value stands in the original', () => {
  it('knows a number however it is written', () => {
    expect(found('Total due: USD 2,210.40', 2210.4)).toEqual(['2,210.40'])
    expect(found('Summe 2.210,40 EUR', 2210.4)).toEqual(['2.210,40'])
    expect(readings('1,234')).toEqual([1234, 1.234])
    expect(readings('1.234.567')).toEqual([1234567])
  })
  it('does not take a part of a code for a number, or a part of a word for a word', () => {
    expect(found('10 boxes of BX-100 and order 5100-2', 100)).toEqual([])
    expect(found('10 boxes of BX-100', 10)).toEqual(['10'])
    expect(found('order 5100-2', 5100)).toEqual([])
    expect(found('the category', 'cat')).toEqual([])
  })
  it('finds words across capitals and line breaks, and guesses nothing', () => {
    expect(found('northwind\nTraders sent this', 'Northwind Traders')).toEqual(['northwind\nTraders'])
    expect(found('Acme purchasing', 'Acme Ltd')).toEqual([])
    expect(found('INVOICE INV-20932', 'INV-20931')).toEqual([])
    expect(found('costs (a+b) each', '(a+b)')).toEqual(['(a+b)'])
  })
  it('expects numbers and codes to be in the original, not judgements', () => {
    expect([2210.4, 'INV-20931', 1, 'urgent', true, null].map(isQuote)).toEqual([true, true, false, false, false, false])
  })
  it('does not take a word of a set for something that was read', () => {
    expect(['invoice', 'Northwind', 'BX-100', 'wrong item', 5].map(isChoice)).toEqual([true, false, false, false, false])
  })
  it('cuts a text at marks that lie over each other', () => {
    expect(piecesOf('abcd', [{ id: 'x', spots: [[0, 3]] }, { id: 'y', spots: [[2, 4]] }])).toEqual([{ text: 'ab', ids: ['x'] }, { text: 'c', ids: ['x', 'y'] }, { text: 'd', ids: ['y'] }])
    expect(piecesOf('ab', [])).toEqual([{ text: 'ab', ids: [] }])
  })
})

describe('the fields of a result and their corrections', () => {
  const data = { lines: [{ sku: 'BX-100', qty: 10 }, { sku: 'BX-1OO', qty: 5 }], total: 1840.5, due: null, fields: { supplier: 'Northwind' }, tags: ['a'], confidence: { total: 0.88 }, missing: ['due'] }
  const { groups } = groupsOf(data)
  it('shows a list of like things as a table and leaves the certainty out of the fields', () => {
    expect(groups.map((g) => [g.key, g.shape])).toEqual([['lines', 'table'], ['total', 'one'], ['due', 'one'], ['fields', 'fields'], ['tags', 'raw']])
    expect(groups.find((g) => g.key === 'total')!.sure).toBe(0.88)
    expect(groups.find((g) => g.key === 'due')!.missing).toBe(true)
  })
  it('sends whole top-level fields and keeps the data it was given as it is', () => {
    const c = correctionsOf(groups, { [keyOf(['lines', 1, 'sku'])]: 'BX-200', [keyOf(['lines', 1, 'qty'])]: '6', [keyOf(['fields', 'supplier'])]: 'Northwind Traders' })
    expect(c.changes).toEqual({ lines: [{ sku: 'BX-100', qty: 10 }, { sku: 'BX-200', qty: 6 }], fields: { supplier: 'Northwind Traders' } })
    expect(c.changed).toHaveLength(3)
    expect(data.lines[1]).toEqual({ sku: 'BX-1OO', qty: 5 })
  })
  it('shows the lines of an order as a table too, what names a line first', () => {
    const line = { qty: 4, sku: 'PLATE-200', found: true, priceOk: true, erpPrice: 45, productId: 'P-4', unitPrice: 45, description: 'Steel plate' }
    const g = groupsOf({ lines: [line] }).groups[0]!
    expect(g.shape).toBe('table')
    expect([...g.columns].sort()).toEqual(Object.keys(line).sort())
    expect(g.columns.indexOf('sku')).toBeLessThan(g.columns.indexOf('unitPrice'))
  })
  it('takes out a row after the other corrections of the list are in', () => {
    const c = correctionsOf(groups, { [rowKey('lines', 0)]: '', [keyOf(['lines', 0, 'qty'])]: '99', [keyOf(['lines', 1, 'qty'])]: '6' })
    expect(c.changes).toEqual({ lines: [{ sku: 'BX-1OO', qty: 6 }] })
    expect(c.changed).toHaveLength(2)
    expect(data.lines).toHaveLength(2)
  })
  it('does not call it a correction when the same value is typed again, and says what cannot be a number', () => {
    expect(correctionsOf(groups, { [keyOf(['total'])]: '1840.50', [keyOf(['due'])]: '' })).toEqual({ changes: {}, changed: [], bad: [] })
    expect(correctionsOf(groups, { [keyOf(['total'])]: 'a lot' }).bad.map((l) => l.key)).toEqual(['total'])
  })
})

describe('what came in', () => {
  it('reads an email and a document', () => {
    expect(originalOf({ from: 'a@b.example', subject: 'PO 1', body: 'Hi', messageId: 'm' })).toEqual({ from: 'a@b.example', subject: 'PO 1', body: 'Hi', rest: { messageId: 'm' } })
    expect(titleOf({ text: 'INVOICE 1\nmore', filename: 'invoice-1.pdf' }, 'x')).toBe('invoice-1.pdf')
    expect([titleOf({ text: 'INVOICE 1\nmore' }, 'x'), titleOf({ n: 1 }, 'x'), titleOf(null, 'x')]).toEqual(['INVOICE 1', 'x', 'x'])
  })
})

describe('the question of a review', () => {
  it('splits the reason from the question', () => {
    expect(askAndWhy('Check it. Why: too big.')).toEqual(['Check it.', 'too big.'])
    expect(askAndWhy('Check it.')).toEqual(['Check it.', ''])
  })
})
