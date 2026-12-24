import { describe, expect, it } from 'vitest'
import { arranged, asDate, asFile, asLink, asMoney, columnsOf, currencyOf, fieldsOf, filterValue, headOf, inOrder, inWords, isLong, isNumeric, isWide, jsonParts, labelOf, leaves, parsedJson, promptParts, splitHidden, summaryOf } from '../web/src/readable-value.ts'

describe('labels', () => {
  it('reads every common way to write a key as words', () => {
    expect(['customerName', 'customer_name', 'ship-to', 'poNumber', 'PONumber', 'orderID', 'vat_rate', 'line1', 'x'].map(labelOf)).toEqual(['Customer name', 'Customer name', 'Ship to', 'PO number', 'PO number', 'Order ID', 'VAT rate', 'Line1', 'X'])
  })
  it('leaves a key that is not made of words as it is', () => {
    expect(['ana@shop.example', 'a/b', 'größe', ''].map(labelOf)).toEqual(['ana@shop.example', 'a/b', 'größe', ''])
  })
})

describe('hidden values', () => {
  it('says what kind of value is hidden, also in the middle of a text', () => {
    expect(splitHidden('[REDACTED_EMAIL]')).toEqual([{ hidden: 'email address' }])
    expect(splitHidden('Call [REDACTED_PHONE] or [REDACTED_NAME].')).toEqual([{ text: 'Call ' }, { hidden: 'phone number' }, { text: ' or ' }, { hidden: 'name' }, { text: '.' }])
    expect(splitHidden('[REDACTED_SOMETHING_NEW]')).toEqual([{ hidden: 'value' }])
    expect([splitHidden('plain'), splitHidden('')]).toEqual([[{ text: 'plain' }], [{ text: '' }]])
  })
})

describe('dates, money and links', () => {
  it('a day stays that day whatever the time zone of the reader', () => {
    expect(asDate('2026-03-01')!.text).toMatch(/2026/)
    expect(asDate('2026-03-01')!.text).toBe(new Date(Date.UTC(2026, 2, 1)).toLocaleDateString(undefined, { dateStyle: 'medium', timeZone: 'UTC' }))
    expect(asDate('2026-03-01T10:15:00')!.text).toBe('2026-03-01 10:15:00')
    expect(asDate('2026-03-01T10:15:00Z')!.exact).toBe('2026-03-01T10:15:00Z')
  })
  it('only ISO dates that exist are dates', () => {
    expect(['01/02/2026', '2026-02-31', '2026-13-01', '20260301', '2026', 'soon'].map(asDate)).toEqual(Array(6).fill(undefined))
  })
  it('an amount is money only when the data names the currency', () => {
    expect(asMoney('unitPrice', 12.5, 'EUR')).toBe((12.5).toLocaleString(undefined, { style: 'currency', currency: 'EUR' }))
    expect([asMoney('unitPrice', 12.5), asMoney('quantity', 3, 'EUR'), asMoney('total', '12', 'EUR')]).toEqual([undefined, undefined, undefined])
    expect([currencyOf({ currency: 'EUR' }), currencyOf({ currency: 'euro' }), currencyOf([]), currencyOf(null)]).toEqual(['EUR', undefined, undefined, undefined])
  })
  it('only web addresses are links', () => {
    expect(asLink('https://shop.example/a?b=1')).toBe('https://shop.example/a?b=1')
    expect(['javascript:alert(1)', 'data:text/html,x', 'see https://shop.example', 'https://', 'https://x.example/?token=[REDACTED_SECRET]'].map(asLink)).toEqual(Array(5).fill(undefined))
  })
  it('a stored document is known by its reference and name', () => {
    expect(asFile({ ref: 't1/mail/a/order.pdf', filename: 'order.pdf', contentType: 'application/pdf' })).toEqual({ ref: 't1/mail/a/order.pdf', name: 'order.pdf', type: 'application/pdf' })
    expect([asFile({ filename: 'order.pdf' }), asFile('order.pdf'), asFile(null)]).toEqual([undefined, undefined, undefined])
    // a list of documents is a list of names to open, not a table of storage keys
    expect(columnsOf([1, 2].map((n) => ({ ref: `t1/mail/a/${n}.pdf`, filename: `${n}.pdf`, contentType: 'application/pdf' })))).toBeUndefined()
  })
})

describe('texts', () => {
  it('a long text is folded at the end of a word', () => {
    const long = 'word '.repeat(200)
    expect([isLong('short'), isLong(long), isLong('a\n'.repeat(9))]).toEqual([false, true, true])
    expect(headOf(long).endsWith('word')).toBe(true)
    expect(headOf('short')).toBe('short')
  })
  it('data inside a text is read as data, also in a code fence', () => {
    expect(parsedJson('{"a":1}')).toEqual({ a: 1 })
    expect(parsedJson('```json\n[1,2]\n```')).toEqual([1, 2])
    expect(['{not json}', 'hello', '12', '"x"', ''].map(parsedJson)).toEqual(Array(5).fill(undefined))
  })
})

describe('tables', () => {
  it('a list of like things is a table', () => {
    const lines = [{ sku: 'A', qty: 2 }, { sku: 'B', qty: 1, note: 'soon' }]
    expect(columnsOf(lines)).toEqual(['sku', 'qty', 'note'])
    expect([isNumeric(lines, 'qty'), isNumeric(lines, 'sku'), isNumeric(lines, 'note')]).toEqual([true, false, false])
  })
  it('one thing, unlike things, deep things and very wide things are not', () => {
    const wide = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`c${i}`, i]))
    for (const list of [[{ a: 1 }], [{ a: 1 }, { b: 1 }, { c: 1 }], [{ a: { b: 1 } }, { a: { b: 2 } }], [wide, wide], ['a', 'b'], [{ t: 'x'.repeat(200) }, { t: 'y' }], []]) expect(columnsOf(list)).toBeUndefined()
  })
})

describe('search and size', () => {
  const v = { order: { poNumber: 'PO-7', lines: [{ sku: 'BOLT', qty: 2 }, { sku: 'NUT', qty: 7 }] }, from: 'Ana' }
  it('keeps only what matches, by label or by value', () => {
    expect(filterValue(v, 'nut')).toEqual({ order: { lines: [{ sku: 'NUT' }] } })
    expect(filterValue(v, 'PO number')).toEqual({ order: { poNumber: 'PO-7' } })
    expect(filterValue(v, 'nothing')).toBeUndefined()
    expect(filterValue(v, '  ')).toBe(v)
  })
  it('counts and sums up', () => {
    expect([leaves(v), leaves(Array(5000).fill(1), 100), summaryOf(v), summaryOf([1]), summaryOf([]), summaryOf(null)]).toEqual([6, 100, '2 fields', '1 entry', 'empty', 'empty'])
  })
})

describe('reading order and prompts', () => {
  it('puts short fields first, then documents, tables, long texts, and what has fields of its own', () => {
    const v = { body: 'one\ntwo', address: { city: 'Oslo' }, from: 'a', lines: [{ sku: 1 }, { sku: 2 }], files: [{ ref: 'r', filename: 'a.pdf' }], total: 3, empty: [] }
    expect(fieldsOf(v).map(([k]) => k)).toEqual(['from', 'total', 'empty', 'files', 'lines', 'body', 'address'])
  })
  // the database gives the keys back by their length
  const stored = { from: 'a', notes: null, total: 3, urgent: true, subject: 's', currency: 'EUR', orderNumber: 'PO-1' }
  it('takes the order of the contract, also inside lists', () => {
    const order = { from: {}, subject: {}, orderNumber: {}, currency: {}, total: {}, urgent: {}, notes: {}, lines: { sku: {}, name: {}, qty: {} } }
    expect(Object.keys(inOrder(stored, order) as object)).toEqual(['from', 'subject', 'orderNumber', 'currency', 'total', 'urgent', 'notes'])
    expect(inOrder({ lines: [{ qty: 1, sku: 'A', name: 'x' }] }, order)).toEqual({ lines: [{ sku: 'A', name: 'x', qty: 1 }] })
    expect(columnsOf((inOrder({ lines: [{ qty: 1, sku: 'A' }, { qty: 2, sku: 'B' }] }, order) as any).lines)).toEqual(['sku', 'qty'])
  })
  it('without a contract what names the thing comes first', () => {
    expect(Object.keys(inOrder(stored) as object)).toEqual(['subject', 'orderNumber', 'from', 'notes', 'total', 'currency', 'urgent'])
  })
  it('puts a field the contract does not name after the ones it names', () => {
    expect(Object.keys(inOrder({ b: 1, subject: 's', a: 1 }, { b: {}, a: {} }) as object)).toEqual(['b', 'a', 'subject'])
  })
  it('a table or a long text needs the whole width, short fields do not', () => {
    expect([isWide(stored), isWide({ lines: [{ a: 1, b: 2, c: 3 }, { a: 1, b: 2, c: 3 }] }), isWide({ body: 'word '.repeat(200) }), isWide('ok'), isWide(null)]).toEqual([false, true, true, false, false])
  })
  it('names a hidden place in one line', () => {
    expect(inWords('call [REDACTED_PHONE] now')).toBe('call (phone number hidden) now')
  })
  it('takes a sent prompt apart only into what the record says it had', () => {
    const sent = 'Write.\n\nExtra instructions for this customer:\nBe formal.\n\nThings to remember (approved by a person):\n- Never say sorry.'
    expect(promptParts(sent, { customer: true, memory: true })).toEqual([{ kind: 'prompt', text: 'Write.' }, { kind: 'customer', text: 'Be formal.' }, { kind: 'memory', text: '- Never say sorry.' }])
    expect(promptParts(sent, { customer: false, memory: false })).toEqual([{ kind: 'prompt', text: sent }])
    expect(promptParts('Write.', { customer: true, memory: true })).toEqual([{ kind: 'prompt', text: 'Write.' }])
  })
})

describe('data inside a prompt', () => {
  it('is set apart from the text around it', () => {
    expect(jsonParts('About order PO-1.\n\nLines:\n[{"sku":"A","note":"a ] in a text"},{"sku":"B"}]\n\nUse 120 words.')).toEqual([{ text: 'About order PO-1.\n\nLines:' }, { json: [{ sku: 'A', note: 'a ] in a text' }, { sku: 'B' }] }, { text: 'Use 120 words.' }])
    expect(jsonParts('Read:\n```json\n{"a":1,"b":2}\n```\nThen answer.')).toEqual([{ text: 'Read:' }, { json: { a: 1, b: 2 } }, { text: 'Then answer.' }])
  })
  it('leaves brackets that are no data, and hidden values, in the text', () => {
    for (const s of ['Write to [REDACTED_EMAIL] {name}', 'see [1] and {}', 'an open { bracket', '', ' two  spaces ']) expect(jsonParts(s)).toEqual([{ text: s }])
  })
  it('does not take long for a text full of open brackets', () => {
    const t = Date.now()
    expect(jsonParts('['.repeat(50_000))).toHaveLength(1)
    expect(Date.now() - t).toBeLessThan(1500)
  })
})

describe('the result of a for-each', () => {
  const each = (nodes: Record<string, unknown>[]) => ({ count: nodes.length, items: nodes.map((n, index) => ({ index, nodes: n, ports: {} })) })
  it('is one row per item with what its box gave', () => {
    const v = arranged(each([{ stock: { sku: 'A', left: 3 } }, { stock: { sku: 'B', left: 0 } }])) as { count: number; items: unknown[] }
    expect(v).toEqual({ count: 2, items: [{ item: 1, sku: 'A', left: 3 }, { item: 2, sku: 'B', left: 0 }] })
    expect(columnsOf(v.items)).toEqual(['item', 'sku', 'left'])
  })
  it('names the boxes when there are several, or when one gave nothing', () => {
    expect(arranged(each([{ a: { n: 1 }, b: 'x' }]))).toEqual({ count: 1, items: [{ item: 1, a: { n: 1 }, b: 'x' }] })
    expect(arranged(each([{ stock: null }]))).toEqual({ count: 1, items: [{ item: 1, stock: null }] })
    expect(arranged(each([{ stock: { sku: 'A' } }, { stock: null }]))).toEqual({ count: 2, items: [{ item: 1, sku: 'A' }, { item: 2 }] })
  })
  it('uses the names of the boxes, the order they run in and the order of their fields', () => {
    const boxes = { read: { label: 'Read the order', out: { po: {}, total: {} } }, book: { label: 'Book it' } }
    const v = arranged(each([{ book: 'ok', read: { total: 3, po: 'P' } }]), boxes) as { items: object[] }
    expect(Object.keys(v.items[0]!)).toEqual(['item', 'Read the order', 'Book it'])
    expect(Object.keys((v.items[0] as any)['Read the order'])).toEqual(['po', 'total'])
  })
  it('leaves every other list alone', () => {
    const v = { items: [{ index: 1, name: 'x' }] }
    expect(arranged(v)).toEqual(v)
  })
})
