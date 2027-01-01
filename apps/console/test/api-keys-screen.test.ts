import { describe, expect, it } from 'vitest'
import { KEY_SCOPES, KEY_VIEWS } from '@ap/services'
import { COLLECTIONS_AND_CHAT, STATE, emptyForm, expiryOf, formWrong, keptTo, keyBody, keyState, scopeWords, turnsOf, turnsWords, viewWords, type KeyForm } from '../web/src/api-keys.ts'

const NOW = new Date('2027-01-01T12:00:00.000Z')
const form = (o: Partial<KeyForm> = {}): KeyForm => ({ ...emptyForm(), name: 'Shop', scopes: ['chat'], ...o })

describe('the words for a key', () => {
  it('has a name and a sentence for every scope and every view the server has', () => {
    for (const s of KEY_SCOPES) { const [name, says] = scopeWords(s); expect(name).not.toBe(s); expect(says).toMatch(/\.$/) }
    for (const v of KEY_VIEWS) { const [name, says] = viewWords(v); expect(name).not.toBe(v); expect(says).toMatch(/\.$/) }
  })
  it('says what the routes do beyond the scope: assistants follow the collections, and a customer key changes less', () => {
    expect(scopeWords('chat')[1]).toContain('every collection it is set to read')
    expect(scopeWords('documents.write')[1]).toContain('changes only the collections of that customer')
    expect(scopeWords('settings.write')[1]).toContain('no customer chosen')
    // every setting of an assistant that PATCH /v1/x/assistants/:name takes from a key is named where the owner decides
    for (const named of ['how it speaks and what it shows', 'answers only from what was found', 'when a person takes over', 'how much of a conversation it reads', 'whether it rewrites a follow-up question', 'how many model steps a turn may take']) expect(scopeWords('settings.write')[1]).toContain(named)
    expect(COLLECTIONS_AND_CHAT).toContain('hidden from every key')
    expect(COLLECTIONS_AND_CHAT).toContain('one that reads a collection off the list of this key is hidden from this key')
    expect(COLLECTIONS_AND_CHAT).toContain('only those that are open to other products and, when the key has a list, on it')
  })
  it('still shows a scope or a view it has no words for', () => {
    expect(scopeWords('tables.read')[0]).toBe('tables.read')
    expect(viewWords('auditor')[0]).toBe('auditor')
  })
  it('knows a key that works from one that expired or was revoked', () => {
    expect(keyState({ revokedAt: null, expiresAt: null }, NOW)).toBe('active')
    expect(keyState({ revokedAt: null, expiresAt: '2027-01-02T00:00:00.000Z' }, NOW)).toBe('active')
    expect(keyState({ revokedAt: null, expiresAt: '2027-01-01T12:00:00.000Z' }, NOW)).toBe('expired')
    expect(keyState({ revokedAt: '2026-12-01T00:00:00.000Z', expiresAt: '2026-11-01T00:00:00.000Z' }, NOW)).toBe('revoked')
    expect(Object.keys(STATE).sort()).toEqual(['active', 'expired', 'revoked'])
  })
  it('says what a key is kept to', () => {
    expect(keptTo({ customer: null, bases: null, assistants: null })).toBe('Everything that is open to other products')
    expect(keptTo({ customer: 'acme', bases: ['help-center'], assistants: ['help-desk', 'sales'] })).toBe('The customer acme. Collection: help-center. Assistants: help-desk, sales')
    expect(keptTo({ customer: null, bases: ['a', 'b', 'c', 'd', 'e'], assistants: [] })).toBe('Collections: a, b, c and 2 more. No assistant')
  })
  it('says the turns of today against the limit', () => {
    expect(turnsWords({ turnsPerDay: null, turnsToday: 12 })).toBe('12 today, no limit')
    expect(turnsWords({ turnsPerDay: 2000, turnsToday: 1250 })).toBe('1,250 of 2,000 today')
  })
})

describe('the form to make a key', () => {
  it('starts with nothing chosen and the view of a customer', () => {
    expect(emptyForm()).toMatchObject({ scopes: [], view: 'customer', someBases: false, someAssistants: false, turns: '', expires: '' })
  })
  it('sends only what was set, so that what is left open stays without a limit', () => {
    expect(keyBody(form())).toEqual({ name: 'Shop', scopes: ['chat'], view: 'customer' })
    expect(keyBody(form({ name: '  Portal ', scopes: ['documents.read', 'chat'], customer: ' acme ', view: 'admin', someBases: true, bases: ['help-center'], someAssistants: true, assistants: ['help-desk'], turns: '500', expires: '2027-03-01T09:30' })))
      .toEqual({ name: 'Portal', scopes: ['documents.read', 'chat'], view: 'admin', customer: 'acme', bases: ['help-center'], assistants: ['help-desk'], turnsPerDay: 500, expiresAt: new Date('2027-03-01T09:30').toISOString() })
    // names that were ticked and then set aside are not sent
    expect(keyBody(form({ someBases: false, bases: ['help-center'] }))).not.toHaveProperty('bases')
    // a limit of no turns at all is a limit
    expect(keyBody(form({ turns: '0' }))).toMatchObject({ turnsPerDay: 0 })
  })
  it('reads the day it stops working in the time of this computer and sends it as one moment', () => {
    expect(expiryOf('')).toBeNull()
    expect(expiryOf('not a date')).toBeUndefined()
    const iso = expiryOf('2027-03-01T09:30')!
    expect(iso).toMatch(/^2027-0[23]-\d\dT\d\d:\d\d:00\.000Z$/)
    expect(new Date(iso).getTime()).toBe(new Date(2027, 2, 1, 9, 30).getTime())
  })
  it('reads the turns of a day', () => {
    expect(turnsOf(' ')).toBeNull()
    expect(turnsOf('250')).toBe(250)
    expect(turnsOf('2.5')).toBeUndefined()
    expect(turnsOf('-1')).toBeUndefined()
    expect(turnsOf('many')).toBeUndefined()
  })
  it('says what is missing before the server has to', () => {
    expect(formWrong(form(), NOW)).toBeUndefined()
    expect(formWrong(form({ name: ' ' }), NOW)).toMatch(/^Give the key a name/)
    expect(formWrong(form({ scopes: [] }), NOW)).toBe('Choose at least one thing the key may do.')
    expect(formWrong(form({ someBases: true }), NOW)).toMatch(/^Choose at least one collection/)
    expect(formWrong(form({ someAssistants: true }), NOW)).toMatch(/^Choose at least one assistant/)
    expect(formWrong(form({ turns: '1.5' }), NOW)).toMatch(/whole number/)
    expect(formWrong(form({ expires: 'soon' }), NOW)).toMatch(/cannot be read/)
    expect(formWrong(form({ expires: '2026-06-01T00:00' }), NOW)).toBe('The day it stops working has passed already.')
    expect(formWrong(form({ expires: '2027-06-01T00:00' }), NOW)).toBeUndefined()
  })
})
