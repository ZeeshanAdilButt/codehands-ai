import { describe, expect, it } from 'vitest'
import { heldReset, memberActions } from '../web/src/member-actions.ts'

const staff = { userId: 'u2', role: 'client-staff', status: 'active' }
const builder = { userId: 'u3', role: 'agency-builder', status: 'active' }

describe('what can be done with a member on People', () => {
  it('lets the owner change the role, remove, disable and make a reset link', () => {
    expect(memberActions({ as: 'agency-owner', userId: 'u1' }, staff)).toEqual({ roles: ['client-admin', 'client-staff'], remove: true, status: 'disable', reset: true })
    expect(memberActions({ as: 'agency-owner', userId: 'u1' }, builder).roles).toEqual(['agency-builder', 'agency-owner'])
  })
  it('offers to enable a disabled user, and no reset link for one', () => {
    expect(memberActions({ as: 'agency-owner', userId: 'u1' }, { ...staff, status: 'disabled' })).toMatchObject({ status: 'enable', reset: false })
  })
  it('lets a client admin change roles and remove access, and nothing the agency owner alone may do', () => {
    expect(memberActions({ as: 'client-admin', userId: 'u1' }, staff)).toEqual({ roles: ['client-admin', 'client-staff'], remove: true, status: null, reset: false })
    expect(memberActions({ as: 'client-admin', userId: 'u1' }, builder)).toEqual({ roles: [], remove: false, status: null, reset: false })
  })
  it('offers nothing on your own seat, or before the viewer is known', () => {
    for (const userId of ['u2', undefined]) expect(memberActions({ as: 'agency-owner', userId }, staff)).toEqual({ roles: [], remove: false, status: null, reset: false })
  })
})

describe('a reset link held because no mail was sent', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')
  const m = (kind: string, to: string, createdAt: string, link: string) => ({ kind, to, createdAt, link })
  it('is the newest reset link for that address that can still work', () => {
    const box = [m('reset', 'sam@acme.com', '2026-01-01T11:50:00Z', 'new'), m('reset', 'sam@acme.com', '2026-01-01T11:10:00Z', 'old'), m('invitation', 'sam@acme.com', '2026-01-01T11:59:00Z', 'invite')]
    expect(heldReset(box, 'sam@acme.com', now)?.link).toBe('new')
    expect(heldReset(box, 'kim@acme.com', now)).toBeUndefined()
    expect(heldReset([m('reset', 'sam@acme.com', '2026-01-01T10:59:00Z', 'gone')], 'sam@acme.com', now)).toBeUndefined()
  })
})
