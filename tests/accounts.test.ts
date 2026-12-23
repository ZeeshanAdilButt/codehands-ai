import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { FixedClock, MemoryMailer, NoMailer, createPgliteDatabase, dumpLogical, migrate } from '@ap/adapters'
import { AccountService, AuthError, can, canGrant, checkPasswordPolicy, hashPassword, needsRehash, verifyPassword, PERMISSIONS, ROLES, type Role } from '@ap/services'
import type { DatabaseRoot } from '@ap/ports'

const COST = { N: 16, r: 8, p: 1 }
const PW = 'correct horse battery'
let root: DatabaseRoot
let clock: FixedClock
let mail: MemoryMailer

async function setup(o: { mailer?: any } = {}) {
  root = await createPgliteDatabase()
  await migrate(root)
  clock = new FixedClock(new Date('2026-11-15T10:00:00Z'))
  mail = new MemoryMailer()
  const acc = new AccountService(root, { clock, mailer: o.mailer ?? mail, cost: COST, consoleUrl: 'https://jiffy.test' })
  return acc
}
afterEach(() => root?.close())

const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    if (e instanceof AuthError) return `${e.status}:${e.code}`
    throw e
  }
  return 'ok'
}

describe('passwords', () => {
  it('hashes with a stored cost, verifies, and never stores the password', async () => {
    const h = await hashPassword(PW, COST)
    expect(h.startsWith('scrypt$16$8$1$')).toBe(true)
    expect(h).not.toContain(PW)
    expect(await verifyPassword(PW, h)).toBe(true)
    expect(await verifyPassword(PW + 'x', h)).toBe(false)
    expect(await verifyPassword(PW, 'garbage')).toBe(false)
    expect(await hashPassword(PW, COST)).not.toBe(h) // salted
    expect(needsRehash(h, { N: 32, r: 8, p: 1 })).toBe(true)
    expect(needsRehash(h, COST)).toBe(false)
  })
  it('refuses weak passwords', () => {
    expect(checkPasswordPolicy('short')).toMatch(/12/)
    expect(checkPasswordPolicy('password123')).toBeTruthy()
    expect(checkPasswordPolicy('aaaaaaaaaaaaaa')).toMatch(/different/)
    expect(checkPasswordPolicy('casey-is-here-1', { email: 'casey@x.com' })).toMatch(/email/)
    expect(checkPasswordPolicy(PW)).toBeNull()
  })
})

describe('permission matrix', () => {
  it('every permission lists only known roles and agency owner holds all of them', () => {
    for (const [perm, roles] of Object.entries(PERMISSIONS)) {
      for (const r of roles) expect(ROLES).toContain(r)
      expect(roles, perm).toContain('agency-owner')
    }
  })
  it('a client admin gets prompts only when the workspace allows them; staff never', () => {
    expect(can('client-admin', 'prompts.read')).toBe(false)
    expect(can('client-admin', 'prompts.write', { allowPrompts: true })).toBe(true)
    expect(can('client-staff', 'prompts.read', { allowPrompts: true })).toBe(false)
    expect(can('agency-builder', 'prompts.write')).toBe(true)
  })
  it('only the owner goes live, builders build, staff only see and answer', () => {
    expect(can('agency-builder', 'live.promote')).toBe(false)
    expect(can('agency-builder', 'build.write')).toBe(true)
    expect(can('client-admin', 'build.write')).toBe(false)
    expect(can('client-staff', 'review.answer')).toBe(true)
    expect(can('client-staff', 'run.cancel')).toBe(false)
  })
  it('grants: owner anywhere, client admin only client seats in their own workspace, nobody else', () => {
    expect(canGrant({ role: 'agency-owner', tenantId: null }, 'agency-builder', null)).toBe(true)
    expect(canGrant({ role: 'client-admin', tenantId: 'a' }, 'client-staff', 'a')).toBe(true)
    expect(canGrant({ role: 'client-admin', tenantId: 'a' }, 'client-staff', 'b')).toBe(false)
    expect(canGrant({ role: 'client-admin', tenantId: 'a' }, 'agency-builder', null)).toBe(false)
    expect(canGrant({ role: 'agency-builder', tenantId: null }, 'client-staff', 'a')).toBe(false)
    expect(canGrant({ role: 'client-staff', tenantId: 'a' }, 'client-staff', 'a')).toBe(false)
  })
})

describe('accounts', () => {
  let acc: AccountService
  beforeEach(async () => {
    acc = await setup()
  })

  it('first-run setup works once, then closes', async () => {
    expect(await acc.hasUsers()).toBe(false)
    await acc.createUser({ email: 'Owner@Agency.test', name: 'Olive', password: PW, role: 'agency-owner' }, { onlyIfEmpty: true })
    expect(await acc.hasUsers()).toBe(true)
    expect(await code(acc.createUser({ email: 'b@agency.test', password: PW, role: 'agency-owner' }, { onlyIfEmpty: true }))).toBe('409:setup_done')
  })

  it('signs in, reads the session, signs out; the token is stored only as a hash', async () => {
    await acc.createUser({ email: 'o@a.test', name: 'O', password: PW, role: 'agency-owner' })
    const s = await acc.login('O@A.test', PW, { ip: '1.1.1.1' })
    expect(s.token.startsWith('jfs_')).toBe(true)
    expect(s.principal.memberships).toMatchObject([{ role: 'agency-owner', tenantId: null }])
    const me = await acc.authenticate(s.token)
    expect(me?.email).toBe('o@a.test')
    expect(JSON.stringify(await root.query('select * from sessions'))).not.toContain(s.token)
    await acc.logout(s.token)
    expect(await acc.authenticate(s.token)).toBeUndefined()
    expect(await acc.authenticate('nonsense')).toBeUndefined()
  })

  it('answers the same way for a wrong password and an unknown email, and throttles guessing', async () => {
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    expect(await code(acc.login('o@a.test', 'wrong password!!'))).toBe('401:bad_credentials')
    expect(await code(acc.login('nobody@a.test', PW))).toBe('401:bad_credentials')
    for (let i = 0; i < 7; i++) await code(acc.login('o@a.test', 'wrong password!!'))
    expect(await code(acc.login('o@a.test', PW))).toBe('429:throttled') // even the right one, while blocked
    clock.advance(16 * 60_000)
    expect(await code(acc.login('o@a.test', PW))).toBe('ok')
  })

  it('expires a session after the idle time, slides it on use, and caps it at the absolute time', async () => {
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    const s = await acc.login('o@a.test', PW)
    clock.advance(6 * 24 * 3600_000)
    expect(await acc.authenticate(s.token)).toBeTruthy() // slides to now + 7 days
    clock.advance(6 * 24 * 3600_000)
    expect(await acc.authenticate(s.token)).toBeTruthy()
    for (let i = 0; i < 4; i++) {
      clock.advance(6 * 24 * 3600_000)
      await acc.authenticate(s.token)
    }
    clock.advance(6 * 24 * 3600_000) // well past 30 days since sign-in
    expect(await acc.authenticate(s.token)).toBeUndefined()
  })

  it('refuses sign-in and kills sessions of a disabled user, but never the last owner', async () => {
    const id = await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    const b = await acc.createUser({ email: 'b@a.test', password: PW, role: 'agency-builder' })
    const s = await acc.login('b@a.test', PW)
    await acc.setUserStatus(b, 'disabled', 'o')
    expect(await acc.authenticate(s.token)).toBeUndefined()
    expect(await code(acc.login('b@a.test', PW))).toBe('401:bad_credentials')
    expect(await code(acc.setUserStatus(id, 'disabled', 'o'))).toBe('409:last_owner')
  })

  it('changes a password, keeps this session and drops the others', async () => {
    const id = await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    const a = await acc.login('o@a.test', PW)
    const b = await acc.login('o@a.test', PW)
    expect(await code(acc.changePassword(id, 'not it not it', 'another long phrase', a.principal.sessionId))).toBe('401:bad_credentials')
    expect(await code(acc.changePassword(id, PW, 'short', a.principal.sessionId))).toBe('400:weak_password')
    await acc.changePassword(id, PW, 'another long phrase', a.principal.sessionId)
    expect(await acc.authenticate(a.token)).toBeTruthy()
    expect(await acc.authenticate(b.token)).toBeUndefined()
    expect(await code(acc.login('o@a.test', PW))).toBe('401:bad_credentials')
    expect(await code(acc.login('o@a.test', 'another long phrase'))).toBe('ok')
  })
})

describe('password reset', () => {
  it('emails a link when SMTP exists; the link works once, ends all sessions, and never says if the email is known', async () => {
    const acc = await setup()
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    const s = await acc.login('o@a.test', PW)
    await acc.requestReset('nobody@a.test')
    expect(mail.sent).toHaveLength(0)
    await acc.requestReset('o@a.test')
    expect(mail.sent).toHaveLength(1)
    const token = /token=(\S+)/.exec(mail.sent[0].text)![1]
    expect(mail.sent[0].text).toContain('https://jiffy.test/reset-password?token=')
    expect(await code(acc.confirmReset(token, 'short'))).toBe('400:weak_password')
    await acc.confirmReset(token, 'a brand new passphrase')
    expect(await acc.authenticate(s.token)).toBeUndefined()
    expect(await code(acc.login('o@a.test', 'a brand new passphrase'))).toBe('ok')
    expect(await code(acc.confirmReset(token, 'yet another passphrase'))).toBe('400:bad_token')
    // a sent message keeps no link in the outbox
    expect(await acc.outbox()).toEqual([])
  })

  it('without SMTP the link is held for the owner, and the owner can make one by hand', async () => {
    const acc = await setup({ mailer: new NoMailer() })
    const id = await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    expect(acc.mailConfigured).toBe(false)
    await acc.requestReset('o@a.test')
    const held = await acc.outbox()
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ to: 'o@a.test', kind: 'reset', status: 'held' })
    const token = /token=(\S+)/.exec(held[0].link!)![1]
    await acc.confirmReset(token, 'a brand new passphrase')
    const made = await acc.resetLinkFor(id, 'cli')
    expect(made.link).toContain('/reset-password?token=')
  })

  it('expires after an hour; a newer link cancels the older one; requests are limited', async () => {
    const acc = await setup()
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    await acc.requestReset('o@a.test')
    await acc.requestReset('o@a.test')
    const [t1, t2] = mail.sent.map((m) => /token=(\S+)/.exec(m.text)![1])
    expect(await code(acc.confirmReset(t1, 'a brand new passphrase'))).toBe('400:bad_token')
    clock.advance(61 * 60_000)
    expect(await code(acc.confirmReset(t2, 'a brand new passphrase'))).toBe('400:bad_token')
    const before = mail.sent.length
    for (let i = 0; i < 10; i++) await acc.requestReset('o@a.test')
    expect(mail.sent.length - before).toBe(5)
  })

  it('a failing mail server leaves the link in the outbox with the error', async () => {
    const acc = await setup({ mailer: { configured: true, send: async () => { throw new Error('relay down') } } })
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    await acc.requestReset('o@a.test')
    expect((await acc.outbox())[0]).toMatchObject({ status: 'failed', error: 'relay down' })
  })
})

describe('workspaces, members and invitations', () => {
  let acc: AccountService
  beforeEach(async () => {
    acc = await setup()
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    await acc.createWorkspace({ id: 'acme', name: 'Acme Foods', contactEmail: 'ops@acme.test' }, 'o')
    await acc.createWorkspace({ id: 'beta', name: 'Beta Parts' }, 'o')
  })

  it('creates workspaces with valid ids and updates their settings', async () => {
    expect(await code(acc.createWorkspace({ id: 'Bad Id', name: 'x' }, 'o'))).toBe('400:auth')
    expect(await code(acc.createWorkspace({ id: 'acme', name: 'x' }, 'o'))).toBe('409:auth')
    const w = await acc.updateWorkspace('acme', { allowPrompts: true, status: 'suspended' }, 'o')
    expect(w).toMatchObject({ allowPrompts: true, status: 'suspended', name: 'Acme Foods' })
    expect((await acc.workspaces(['beta'])).map((x) => x.id)).toEqual(['beta'])
  })

  it('invites by link, accepts once, makes the account and the seat, and the link dies after', async () => {
    const inv = await acc.invite({ email: 'Dana@Acme.test', role: 'client-admin', tenantId: 'acme', by: 'o@a.test' })
    expect(inv.emailed).toBe(true)
    expect(inv.link).toContain('https://jiffy.test/accept-invite?token=')
    const token = inv.link.split('token=')[1]
    expect(await acc.invitationInfo(token)).toMatchObject({ email: 'dana@acme.test', role: 'client-admin', workspaceName: 'Acme Foods', hasAccount: false })
    expect(await code(acc.acceptInvitation(token, { name: 'Dana', password: 'short' }))).toBe('400:weak_password')
    const s = await acc.acceptInvitation(token, { name: 'Dana', password: PW })
    expect(s.principal.memberships).toMatchObject([{ role: 'client-admin', tenantId: 'acme' }])
    expect(await code(acc.acceptInvitation(token, { name: 'Dana', password: PW }))).toBe('404:bad_token')
    expect(await acc.invitations()).toEqual([])
  })

  it('an invitation for an existing account needs that account password; a new invite replaces an old one', async () => {
    const first = await acc.invite({ email: 'o@a.test', role: 'client-staff', tenantId: 'beta', by: 'o' })
    const second = await acc.invite({ email: 'o@a.test', role: 'client-staff', tenantId: 'beta', by: 'o' })
    expect(await code(acc.invitationInfo(first.link.split('token=')[1]))).toBe('404:bad_token')
    const t = second.link.split('token=')[1]
    expect(await code(acc.acceptInvitation(t, { password: 'not the password!!' }))).toBe('401:bad_credentials')
    const s = await acc.acceptInvitation(t, { password: PW })
    expect(s.principal.memberships.map((m) => m.role).sort()).toEqual(['agency-owner', 'client-staff'])
    expect(await code(acc.invite({ email: 'o@a.test', role: 'client-staff', tenantId: 'beta', by: 'o' }))).toBe('409:exists')
  })

  it('expires and revokes invitations, and holds the link when there is no SMTP', async () => {
    const a = await acc.invite({ email: 'x@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })
    clock.advance(8 * 24 * 3600_000)
    expect(await code(acc.invitationInfo(a.link.split('token=')[1]))).toBe('404:bad_token')
    const b = await acc.invite({ email: 'y@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })
    await acc.revokeInvitation(b.id, 'o')
    expect(await code(acc.invitationInfo(b.link.split('token=')[1]))).toBe('404:bad_token')
    // same database, no mail server
    const local = new AccountService(root, { clock, mailer: new NoMailer(), cost: COST, consoleUrl: 'https://jiffy.test' })
    const c = await local.invite({ email: 'z@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })
    expect(c.emailed).toBe(false)
    expect((await local.outbox())[0]).toMatchObject({ kind: 'invitation', link: c.link })
  })

  it('validates role and workspace on invite', async () => {
    expect(await code(acc.invite({ email: 'x@y.test', role: 'client-staff', tenantId: null, by: 'o' }))).toBe('400:auth')
    expect(await code(acc.invite({ email: 'x@y.test', role: 'client-staff', tenantId: 'nope', by: 'o' }))).toBe('404:auth')
    expect(await code(acc.invite({ email: 'not-an-email', role: 'agency-builder', by: 'o' }))).toBe('400:auth')
    expect(await code(acc.invite({ email: 'x@y.test', role: 'boss' as Role, by: 'o' }))).toBe('400:auth')
  })

  it('lists, re-roles and removes members, never leaving the agency without an owner', async () => {
    const t = (await acc.invite({ email: 'd@acme.test', role: 'client-staff', tenantId: 'acme', by: 'o' })).link.split('token=')[1]
    await acc.acceptInvitation(t, { name: 'D', password: PW })
    const rows = await acc.members()
    expect(rows).toHaveLength(2)
    expect((await acc.members(['acme'])).map((m) => m.email)).toEqual(['d@acme.test'])
    expect(await acc.members(['beta'])).toEqual([])
    const d = rows.find((r) => r.email === 'd@acme.test')!
    await acc.setMemberRole(d.membershipId, 'client-admin', 'o')
    expect((await acc.member(d.membershipId))!.role).toBe('client-admin')
    expect(await code(acc.setMemberRole(d.membershipId, 'agency-builder', 'o'))).toBe('400:auth')
    const o = rows.find((r) => r.email === 'o@a.test')!
    expect(await code(acc.setMemberRole(o.membershipId, 'agency-builder', 'o'))).toBe('409:last_owner')
    expect(await code(acc.removeMember(o.membershipId, 'o'))).toBe('409:last_owner')
    await acc.removeMember(d.membershipId, 'o')
    expect(await acc.members(['acme'])).toEqual([])
  })

  it('writes an event for each change', async () => {
    await acc.login('o@a.test', PW)
    const actions = (await acc.audit()).map((e) => e.action)
    expect(actions).toEqual(expect.arrayContaining(['login', 'workspace.created', 'user.created']))
  })
})

describe('links held for the owner', () => {
  const stored = () => root.query<{ body: string | null; link: string | null }>('select body, link from mail_outbox order by created_at')
  const token = (link: string) => link.split('token=')[1]!

  it('are kept only while they work, never as part of a message, and stay out of a backup', async () => {
    const acc = await setup({ mailer: new NoMailer() })
    await acc.createUser({ email: 'o@a.test', password: PW, role: 'agency-owner' })
    const used = await acc.invite({ email: 'used@a.test', role: 'agency-builder', by: 'o' })
    const revoked = await acc.invite({ email: 'revoked@a.test', role: 'agency-builder', by: 'o' })
    const open = await acc.invite({ email: 'open@a.test', role: 'agency-builder', by: 'o' })
    expect((await stored()).map((r) => r.body)).toEqual([null, null, null])
    expect((await stored()).map((r) => r.link)).toEqual([used.link, revoked.link, open.link])

    await acc.acceptInvitation(token(used.link), { password: PW })
    await acc.revokeInvitation(revoked.id, 'o')
    expect((await stored()).map((r) => r.link)).toEqual([open.link])

    await acc.requestReset('o@a.test')
    const reset = (await acc.outbox()).find((r) => r.kind === 'reset')!.link!
    await acc.confirmReset(token(reset), 'another long passphrase')
    expect((await stored()).map((r) => r.link)).toEqual([open.link])

    expect(Object.keys((await dumpLogical(root)).tables)).not.toContain('mail_outbox')
    clock.advance(8 * 24 * 3600_000)
    expect(await acc.outbox()).toEqual([])
    expect(await stored()).toEqual([])
  })
})
