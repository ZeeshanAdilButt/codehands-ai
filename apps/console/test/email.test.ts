import { describe, expect, it } from 'vitest'
import { emailOk } from '../web/src/email.ts'

describe('the email check in the forms', () => {
  it('accepts ordinary addresses, including ones with the letter s', () => {
    for (const a of ['sam@acme.com', 'susan.ross@sales.business.co', '  sam@acme.com  ', 'a+b@x.io']) expect(emailOk(a), a).toBe(true)
  })
  it('refuses what is not an address', () => {
    for (const a of ['', 'sam', 'sam@acme', 'sam @acme.com', 'sam@@acme.com', 'sam@acme.']) expect(emailOk(a), a).toBe(false)
  })
})
