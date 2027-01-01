import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import type { Platform } from '@ap/control-api'
import { KEY_SCOPES, parseApiKey } from '@ap/services'
import { T, miniPlatform } from './helpers.ts'

/** A clock the test moves by hand, so expiry and the one-minute rule need no waiting. */
let at = new Date('2027-03-01T10:00:00Z').getTime()
const clock = { now: () => new Date(at) }
const minutes = (n: number) => void (at += n * 60_000)

let p: Platform
const B = 'beta'

beforeAll(async () => {
  p = await miniPlatform([], { clock })
  await p.services.admin.ensureTenant(B)
})
afterAll(() => p.close())

const audit = (tenant: string) => p.root.forTenant(tenant).query<{ actor: string; action: string; target: string; detail: any }>(`select actor, action, target, detail from audit_log where action like 'api_key.%' order by id`)

describe('making a key', () => {
  it('answers the whole key once, stores only a hash, and writes it to the audit log', async () => {
    const made = await p.apiKeys.create(T, { name: '  Shop site  ', scopes: ['chat', 'documents.read'], customer: 'acme', turnsPerDay: 50 }, 'olive@agency.test')
    expect(made.key).toMatch(new RegExp(`^chk_${T}\\.key_[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]{40,}$`))
    expect(parseApiKey(made.key)).toEqual({ tenantId: T, id: made.id })
    expect(made).toMatchObject({
      tenantId: T, name: 'Shop site', scopes: ['documents.read', 'chat'], customer: 'acme', view: 'customer', assistants: null, bases: null,
      turnsPerDay: 50, createdBy: 'olive@agency.test', createdAt: '2027-03-01T10:00:00.000Z', lastUsedAt: null, expiresAt: null, revokedAt: null,
    })
    // the start shows the workspace, the id and four characters of the secret, and no more
    expect(made.key.startsWith(made.start)).toBe(true)
    expect(made.start.length).toBe(made.key.length - made.key.split('.')[2]!.length + 4)

    const [row] = await p.root.query('select * from api_keys where id = $1', [made.id])
    const secret = made.key.split('.')[2]!
    expect(row.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(row)).not.toContain(secret)
    const log = await audit(T)
    expect(log.at(-1)).toMatchObject({ actor: 'olive@agency.test', action: 'api_key.created', target: made.id, detail: { name: 'Shop site', scopes: ['documents.read', 'chat'], customer: 'acme' } })
    expect(JSON.stringify(log)).not.toContain(secret)
    expect(JSON.stringify(log)).not.toContain(row.hash)
  })

  it('refuses a key with no name, no scope, an unknown scope, a wrong view, a bad limit or a date that has passed', async () => {
    const make = (k: Record<string, unknown>) => p.apiKeys.create(T, { name: 'x', scopes: ['chat'], ...k } as any, 'me')
    await expect(make({ name: '  ' })).rejects.toThrow(/name/)
    await expect(make({ scopes: [] })).rejects.toThrow(/at least one scope/)
    await expect(make({ scopes: ['chat', 'everything'] })).rejects.toThrow(/unknown scope "everything"/)
    await expect(make({ view: 'owner' })).rejects.toThrow(/customer or admin/)
    await expect(make({ turnsPerDay: -1 })).rejects.toThrow(/turnsPerDay/)
    await expect(make({ turnsPerDay: 1.5 })).rejects.toThrow(/turnsPerDay/)
    await expect(make({ customer: ' ' })).rejects.toThrow(/customer/)
    await expect(make({ assistants: ['ok', ''] })).rejects.toThrow(/assistants/)
    await expect(make({ expiresAt: 'soon' })).rejects.toThrow(/date/)
    await expect(make({ expiresAt: '2027-03-01T09:59:00Z' })).rejects.toThrow(/future/)
  })

  it('keeps every scope the design names, and narrows a key to assistants and collections', async () => {
    expect(KEY_SCOPES).toEqual(['documents.read', 'documents.write', 'settings.read', 'settings.write', 'chat'])
    // a later minute than the first key, so "the newest first" below does not hang on two random ids
    minutes(1)
    const made = await p.apiKeys.create(T, { name: 'Back office', scopes: [...KEY_SCOPES], view: 'admin', assistants: ['help', 'help'], bases: [] }, 'me')
    expect(made).toMatchObject({ scopes: [...KEY_SCOPES], view: 'admin', assistants: ['help'], bases: [], customer: null, turnsPerDay: null })
  })
})

describe('the list', () => {
  it('shows the keys of one workspace, the newest first, and never the key or its hash', async () => {
    minutes(1)
    const other = await p.apiKeys.create(B, { name: 'Beta key', scopes: ['chat'] }, 'me')
    const list = await p.apiKeys.list(T)
    expect(list.map((k) => k.name)).toEqual(['Back office', 'Shop site'])
    expect(list.every((k) => k.tenantId === T && k.turnsToday === 0)).toBe(true)
    for (const k of list) expect(Object.keys(k).sort()).toEqual(['assistants', 'bases', 'createdAt', 'createdBy', 'customer', 'expiresAt', 'id', 'lastUsedAt', 'name', 'revokedAt', 'scopes', 'start', 'tenantId', 'turnsPerDay', 'turnsToday', 'view'])
    expect((await p.apiKeys.list(B)).map((k) => k.id)).toEqual([other.id])
  })
})

describe('checking a key', () => {
  it('gives the record for the right key and nothing for a wrong, cut or rewritten one', async () => {
    const a = await p.apiKeys.create(T, { name: 'A', scopes: ['chat'] }, 'me')
    const b = await p.apiKeys.create(B, { name: 'B', scopes: ['chat'] }, 'me')
    expect(await p.apiKeys.check(a.key)).toMatchObject({ id: a.id, tenantId: T, scopes: ['chat'] })
    const [ws, id, secret] = a.key.slice(4).split('.') as [string, string, string]
    const wrong = [
      '', 'chk_', 'jfs_abc', `chk_${ws}.${id}`, `chk_${ws}.${id}.${secret}.more`, `${ws}.${id}.${secret}`,
      `chk_${ws}.${id}.${secret.slice(0, -1)}x`, `chk_${ws}.${id}.${secret}x`, `chk_${ws}.key_nobody.${secret}`,
      // the key of workspace A with another workspace written into it, and the secret of one key with the id of another
      `chk_${B}.${id}.${secret}`, `chk_nowhere.${id}.${secret}`, `chk_${B}.${b.id}.${secret}`, `chk_${ws}.${b.id}.${secret}`,
      `chk_../x.${id}.${secret}`, `chk_${ws}'; drop table api_keys; --.${id}.${secret}`,
    ]
    for (const k of wrong) expect(await p.apiKeys.check(k), k).toBeUndefined()
    // the record says which workspace the key belongs to: the one in the key, which its rows were read with
    expect((await p.apiKeys.check(b.key))?.tenantId).toBe(B)
  })

  it('writes the last use once, not again inside a minute, and again after it', async () => {
    const k = await p.apiKeys.create(T, { name: 'Busy', scopes: ['chat'] }, 'me')
    const last = async () => (await p.apiKeys.list(T)).find((x) => x.id === k.id)!.lastUsedAt
    expect(await last()).toBeNull()
    const first = new Date(at).toISOString()
    expect((await p.apiKeys.check(k.key))?.lastUsedAt).toBe(first)
    expect(await last()).toBe(first)
    at += 59_000
    expect((await p.apiKeys.check(k.key))?.lastUsedAt).toBe(first)
    expect(await last()).toBe(first)
    at += 1_000
    const second = new Date(at).toISOString()
    expect((await p.apiKeys.check(k.key))?.lastUsedAt).toBe(second)
    expect(await last()).toBe(second)
  })

  it('stops at the time the key expires', async () => {
    const k = await p.apiKeys.create(T, { name: 'Short', scopes: ['chat'], expiresAt: new Date(at + 10 * 60_000).toISOString() }, 'me')
    minutes(9)
    expect(await p.apiKeys.check(k.key)).toMatchObject({ id: k.id })
    minutes(1)
    expect(await p.apiKeys.check(k.key)).toBeUndefined()
  })

  it('stops when the key is revoked, which is written to the audit log once', async () => {
    const k = await p.apiKeys.create(T, { name: 'Gone', scopes: ['chat'] }, 'me')
    expect(await p.apiKeys.check(k.key)).toBeDefined()
    const revoked = await p.apiKeys.revoke(T, k.id, 'olive@agency.test')
    expect(revoked.revokedAt).toBe(new Date(at).toISOString())
    expect(await p.apiKeys.check(k.key)).toBeUndefined()
    minutes(5)
    // a second time changes nothing
    expect((await p.apiKeys.revoke(T, k.id, 'someone else')).revokedAt).toBe(revoked.revokedAt)
    expect((await audit(T)).filter((a) => a.target === k.id).map((a) => [a.action, a.actor])).toEqual([['api_key.created', 'me'], ['api_key.revoked', 'olive@agency.test']])
    expect((await p.apiKeys.list(T)).find((x) => x.id === k.id)?.revokedAt).toBe(revoked.revokedAt)
  })

  it('cannot revoke the key of another workspace, or one that does not exist', async () => {
    const k = await p.apiKeys.create(B, { name: 'Theirs', scopes: ['chat'] }, 'me')
    await expect(p.apiKeys.revoke(T, k.id, 'me')).rejects.toThrow(/no key/)
    await expect(p.apiKeys.revoke(T, 'key_nobody', 'me')).rejects.toThrow(/no key/)
    expect(await p.apiKeys.check(k.key)).toBeDefined()
  })
})

describe('turns per day', () => {
  it('lets a key with a limit take that many turns a day, and starts again the next day', async () => {
    const k = await p.apiKeys.create(T, { name: 'Three a day', scopes: ['chat'], turnsPerDay: 3 }, 'me')
    expect([await p.apiKeys.take(T, k.id), await p.apiKeys.take(T, k.id), await p.apiKeys.take(T, k.id)]).toEqual([true, true, true])
    expect(await p.apiKeys.take(T, k.id)).toBe(false)
    expect(await p.apiKeys.take(T, k.id)).toBe(false)
    expect((await p.apiKeys.list(T)).find((x) => x.id === k.id)?.turnsToday).toBe(3)
    minutes(24 * 60)
    expect(await p.apiKeys.take(T, k.id)).toBe(true)
    expect((await p.apiKeys.list(T)).find((x) => x.id === k.id)?.turnsToday).toBe(1)
  })

  it('gives out the last turn once when many ask at the same moment', async () => {
    const k = await p.apiKeys.create(T, { name: 'Five', scopes: ['chat'], turnsPerDay: 5 }, 'me')
    const got = await Promise.all(Array.from({ length: 12 }, () => p.apiKeys.take(T, k.id)))
    expect(got.filter(Boolean)).toHaveLength(5)
  })

  it('has no limit when none is set, none at all with 0, and nothing for a key that is not there or not of this workspace', async () => {
    const open = await p.apiKeys.create(T, { name: 'Open', scopes: ['chat'] }, 'me')
    for (let i = 0; i < 6; i++) expect(await p.apiKeys.take(T, open.id)).toBe(true)
    expect((await p.apiKeys.list(T)).find((x) => x.id === open.id)?.turnsToday).toBe(6)
    const none = await p.apiKeys.create(T, { name: 'None', scopes: ['chat'], turnsPerDay: 0 }, 'me')
    expect(await p.apiKeys.take(T, none.id)).toBe(false)
    expect(await p.apiKeys.take(T, 'key_nobody')).toBe(false)
    expect(await p.apiKeys.take(B, open.id)).toBe(false)
  })
})
