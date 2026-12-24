import { describe, expect, it } from 'vitest'
import { mailRule, ruleOf, ruleValue, rulesInShort, runCustomerLine } from '../web/src/customer-view.ts'

describe('the words about a customer', () => {
  it('a run says how the customer was recognised and which text was used', () => {
    const run = { customer: 'contoso', recognised: { by: 'domain' as const }, usedCustomerTexts: [{ key: 'reply.draft', version: 3 }] }
    expect(runCustomerLine(run)).toBe(', recognised by the mail domain, customer text version 3')
    expect(runCustomerLine({ ...run, usedCustomerTexts: [] })).toBe(', recognised by the mail domain')
    expect(runCustomerLine({ ...run, usedCustomerTexts: [{ key: 'a', version: 1 }, { key: 'b', version: 2 }] })).toBe(', recognised by the mail domain, customer texts a version 1, b version 2')
    expect(runCustomerLine({ ...run, recognised: { by: 'field', place: '$.order.account' } })).toBe(', recognised by the field order.account, customer text version 3')
    expect(runCustomerLine({ customer: 'contoso', recognised: null, usedCustomerTexts: [] })).toBe('')
  })

  it('says when the rules of more than one customer fit, and nothing when nobody was found', () => {
    expect(runCustomerLine({ customer: null, recognised: { by: 'unclear' }, usedCustomerTexts: [] })).toMatch(/more than one customer/)
    expect(runCustomerLine({ customer: null, recognised: null, usedCustomerTexts: [] })).toBe('')
  })

  it('makes a rule of what a person typed', () => {
    expect(mailRule(' contoso.example ')).toEqual({ kind: 'domain', value: 'contoso.example' })
    expect(mailRule('@contoso.example')).toEqual({ kind: 'domain', value: '@contoso.example' })
    expect(mailRule('ana@contoso.example')).toEqual({ kind: 'address', value: 'ana@contoso.example' })
    expect(ruleOf('field', 'order.account', 'C-1, C-2,')).toEqual({ kind: 'field', path: 'order.account', values: ['C-1', 'C-2'] })
  })

  it('writes the rules in short', () => {
    const field = { kind: 'field' as const, path: '$.order.account', values: ['C-1', 'C-2'] }
    expect(ruleValue(field)).toBe('order.account is C-1 or C-2')
    expect(rulesInShort([{ kind: 'domain', value: 'a.example' }, field, { kind: 'header', name: 'X-Shop', value: '1' }])).toBe('a.example, order.account is C-1 or C-2 and 1 more')
  })
})
