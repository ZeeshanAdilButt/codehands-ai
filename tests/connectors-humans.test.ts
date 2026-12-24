import { describe, it, expect } from 'vitest'
import { parseChanges, signLink, verifyLink } from '@ap/connectors'

describe('signed review links', () => {
  it('reads back what was signed, and nothing expired, altered or signed with another secret', () => {
    const token = signLink('link-secret', { t: 't1', r: 'r1', to: 'a@example.test', e: 4e9 })
    expect(verifyLink('link-secret', token)).toMatchObject({ t: 't1', r: 'r1', to: 'a@example.test' })
    expect(verifyLink('other-secret', token)).toBeUndefined()
    expect(verifyLink('link-secret', token.slice(0, -2) + 'xx')).toBeUndefined()
    expect(verifyLink('link-secret', signLink('link-secret', { t: 't1', r: 'r1', e: 10 }))).toBeUndefined()
  })
})

describe('reading corrections', () => {
  it('reads JSON, field = value lines, and leftover text as a comment', () => {
    expect(parseChanges('{"qty": 5}')).toEqual({ changes: { qty: 5 } })
    expect(parseChanges('qty = 20\ncustomerName: Acme Ltd\nplease check')).toEqual({ changes: { qty: 20, customerName: 'Acme Ltd' }, comment: 'please check' })
    expect(parseChanges('   ')).toEqual({ changes: {} })
    // the name shown on the page is taken for the field it stands for
    expect(parseChanges('Contact name = Jane Doe\nqty: 3', ['contactName', 'qty'])).toEqual({ changes: { contactName: 'Jane Doe', qty: 3 } })
  })
})
