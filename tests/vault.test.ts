import { afterAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EnvVault, FileVault, LayeredVault } from '@ap/adapters'
import { CONNECTOR_LIBRARY, buildSecret, missingSettings, secretSpecFor, settingsFor } from '@ap/control-api'

const dir = mkdtempSync(join(tmpdir(), 'vault-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

describe('the encrypted local vault', () => {
  it('stores secrets encrypted, keeps them across a reopen, and holds no plain text', async () => {
    const o = { file: join(dir, 'a.enc.json'), keyFile: join(dir, 'a.key') }
    const v = new FileVault(o)
    expect(await v.get('x')).toBeUndefined()
    await v.set('crm/token', 'sk-live-very-secret-123')
    await v.set('db', 'postgres://user:hunter2@host/db')
    expect(await new FileVault(o).get('crm/token')).toBe('sk-live-very-secret-123')
    expect(await v.names()).toEqual(['crm/token', 'db'])
    const raw = readFileSync(o.file, 'utf8')
    expect(raw).not.toContain('very-secret')
    expect(raw).not.toContain('hunter2')
    expect(raw).not.toContain('crm/token')
    expect(JSON.parse(raw)).toMatchObject({ v: 1 })
    expect(await v.delete('db')).toBe(true)
    expect(await v.delete('db')).toBe(false)
    expect(await v.names()).toEqual(['crm/token'])
    expect(existsSync(o.keyFile)).toBe(true)
  })
  it('a passphrase from the environment replaces the key file', async () => {
    const o = { file: join(dir, 'b.enc.json'), keyFile: join(dir, 'b.key'), passphrase: 'a long passphrase of mine' }
    await new FileVault(o).set('k', 'v1')
    expect(existsSync(o.keyFile)).toBe(false)
    expect(await new FileVault(o).get('k')).toBe('v1')
    expect(await new FileVault({ ...o, passphrase: 'the wrong passphrase' }).get('k')).toBeUndefined()
  })
  it('never overwrites a vault it cannot open, and says why', async () => {
    const o = { file: join(dir, 'c.enc.json'), keyFile: join(dir, 'c.key') }
    await new FileVault(o).set('keep', 'me')
    writeFileSync(o.keyFile, Buffer.alloc(32, 7).toString('base64'))
    const broken = new FileVault(o)
    expect(await broken.get('keep')).toBeUndefined()
    expect(broken.error).toMatch(/could not be opened/)
    await expect(broken.set('new', 'x')).rejects.toThrow(/could not be opened/)
  })
  it('looks in the environment first, then in the file', async () => {
    const file = new FileVault({ file: join(dir, 'd.enc.json'), keyFile: join(dir, 'd.key') })
    await file.set('A', 'from-file')
    await file.set('B', 'from-file')
    const v = new LayeredVault([new EnvVault({ A: 'from-env' }), file])
    expect(await v.get('A')).toBe('from-env')
    expect(await v.get('B')).toBe('from-file')
    expect(await v.get('C')).toBeUndefined()
    await v.set('C', 'written-via-layered')
    expect(await file.get('C')).toBe('written-via-layered')
    expect(await v.get('C')).toBe('written-via-layered')
    expect(await v.names()).toEqual(['A', 'B', 'C'])
    expect(await v.delete('C')).toBe(true)
    expect(await file.get('C')).toBeUndefined()
  })
})

describe('the connection form: settings and secrets by kind', () => {
  it('lists every kind the owner asked for', () => {
    expect(CONNECTOR_LIBRARY.map((k) => k.kind)).toEqual(expect.arrayContaining(['rest', 'sql-postgres', 'mysql', 'mssql', 'gmail', 'smtp', 'hubspot', 'odoo', 'business-central', 'slack', 'whatsapp']))
    for (const k of CONNECTOR_LIBRARY) expect(k.testCall.length, k.kind).toBeGreaterThan(5)
  })
  it('builds the secret string each driver reads', () => {
    expect(buildSecret('hubspot', {}, { token: ' pat-na1-abc ' })).toBe('pat-na1-abc')
    expect(JSON.parse(buildSecret('gmail', {}, { clientId: 'i', clientSecret: 's', refreshToken: 'r' }))).toEqual({ clientId: 'i', clientSecret: 's', refreshToken: 'r' })
    expect(JSON.parse(buildSecret('business-central', {}, { clientId: 'i', clientSecret: 's' }))).toEqual({ clientId: 'i', clientSecret: 's' })
    expect(buildSecret('sql-postgres', {}, { connectionString: 'postgres://u:p@h/d' })).toBe('postgres://u:p@h/d')
    expect(buildSecret('slack', {}, { token: 'xoxb-1' })).toBe('xoxb-1')
    expect(buildSecret('rest', { authType: 'bearer' }, { token: 't' })).toBe('t')
    expect(JSON.parse(buildSecret('rest', { authType: 'basic' }, { username: 'u', password: 'p' }))).toEqual({ username: 'u', password: 'p' })
    expect(buildSecret('rest', { authType: 'oauth2_client_credentials' }, { clientSecret: 'cs' })).toBe('cs')
  })
  it('says in words which part is missing', () => {
    expect(() => buildSecret('gmail', {}, { clientId: 'i' })).toThrow('The secret needs: Google client secret, Refresh token.')
    expect(() => buildSecret('rest', {}, { token: 't' })).toThrow(/Pick the sign-in style/)
    expect(secretSpecFor('rest', { authType: 'basic' })!.fields.map((f) => f.key)).toEqual(['username', 'password'])
  })
  it('turns the flat form into the settings the drivers read', () => {
    expect(settingsFor('smtp', { host: 'smtp.x.com', port: '465', user: 'me@x.com', from: 'Me <me@x.com>', 'imap.host': 'imap.x.com' })).toEqual({ host: 'smtp.x.com', port: 465, secure: true, user: 'me@x.com', from: 'Me <me@x.com>', imap: { host: 'imap.x.com', mailbox: 'INBOX', user: 'me@x.com' } })
    expect(settingsFor('rest', { baseUrl: 'https://api.x.com', authType: 'api_key', keyName: 'x-key' })).toEqual({ baseUrl: 'https://api.x.com', auth: { type: 'api_key', in: 'header', name: 'x-key' } })
    expect(settingsFor('rest', { baseUrl: 'https://api.x.com', authType: 'oauth2_client_credentials', tokenUrl: 'https://t', clientId: 'cid' })).toEqual({ baseUrl: 'https://api.x.com', auth: { type: 'oauth2_client_credentials', tokenUrl: 'https://t', clientId: 'cid' } })
    expect(settingsFor('odoo', { baseUrl: 'https://c.odoo.com', database: 'prod' })).toEqual({ baseUrl: 'https://c.odoo.com', database: 'prod' })
    expect(settingsFor('whatsapp', { phoneNumberId: '123' })).toEqual({ phoneNumberId: '123' })
  })
  it('knows which settings are required, only while their field is showing', () => {
    expect(missingSettings('odoo', {})).toEqual(['Odoo address'])
    expect(missingSettings('rest', { baseUrl: 'https://a', authType: 'bearer' })).toEqual([])
    expect(missingSettings('rest', { baseUrl: 'https://a', authType: 'oauth2_client_credentials' })).toEqual(['Token address', 'Client id'])
    expect(missingSettings('business-central', { tenantId: 't' })).toEqual(['Environment'])
  })
})
