/** The routes of the Customers and Prompts screens, through the app with its permissions. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, type Platform } from '@ap/control-api'
import { basicLib, miniPlatform, T } from './helpers.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const call = async (method: string, path: string, body?: unknown, o: { role?: string; tenant?: string } = {}) => {
  const r = await app.request(path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { authorization: 'Bearer k-test', 'content-type': 'application/json', 'x-tenant-id': o.tenant ?? T, 'x-role': o.role ?? 'agency-owner' },
  })
  const text = await r.text()
  return { status: r.status, body: (text ? JSON.parse(text) : undefined) as any }
}
const TEXTS = '/v1/prompts/reply.draft/customers/contoso'

beforeAll(async () => {
  p = await miniPlatform(basicLib)
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant('t2')
  await p.services.prompts.addVersion(T, 'reply.draft', 'Answer {{subject}}', { by: 'dana' })
})
afterAll(() => p.close())

describe('customers', () => {
  it('adds one, tries a message, and refuses a rule somebody else has', async () => {
    expect(await call('POST', '/v1/customers', { name: 'Contoso', match: [{ kind: 'domain', value: 'contoso.example' }], values: { tone: 'dry' } })).toMatchObject({ status: 201, body: { id: 'contoso' } })
    expect((await call('POST', '/v1/customers/contoso/match-test', { sample: 'From: Ana <ana@contoso.example>\nSubject: Hi\n\nHello' })).body).toMatchObject({ customer: { id: 'contoso', name: 'Contoso' }, isThis: true })
    expect((await call('POST', '/v1/customers/contoso/match-test', { sample: 'ana@other.example' })).body).toMatchObject({ customer: null, isThis: false })
    expect((await call('POST', '/v1/customers', { name: 'Fabrikam', match: [{ kind: 'domain', value: 'contoso.example' }] })).status).toBe(409)
  })

  it('are not seen or changed from another workspace', async () => {
    expect((await call('GET', '/v1/customers', undefined, { tenant: 't2' })).body.customers).toEqual([])
    expect((await call('GET', '/v1/customers/contoso', undefined, { tenant: 't2' })).status).toBe(404)
    expect((await call('PATCH', '/v1/customers/contoso', { name: 'X' }, { tenant: 't2' })).status).toBe(404)
  })
})

describe('the text of a customer', () => {
  it('is a draft until it is made live, and an earlier version can be live again', async () => {
    expect((await call('POST', `${TEXTS}/versions`, { text: 'One' })).body).toMatchObject({ version: 1, live: false })
    expect((await call('PUT', `${TEXTS}/labels/live`, { version: 1 })).status).toBeLessThan(300)
    expect((await call('POST', `${TEXTS}/versions`, { text: 'Two', live: true })).body).toMatchObject({ version: 2, live: true })
    await call('PUT', `${TEXTS}/labels/live`, { version: 1 })
    const [text] = (await call('GET', '/v1/prompts/reply.draft/customers')).body
    expect(text).toMatchObject({ customer: 'contoso', name: 'Contoso', live: 1 })
    expect(text.versions.map((v: { version: number }) => v.version)).toEqual([2, 1])
    expect((await call('PUT', `${TEXTS}/labels/live`, { version: 9 })).status).toBe(404)
  })

  it('shows in the preview with the values of the customer', async () => {
    const { body } = await call('POST', '/v1/prompts/reply.draft/preview', { customer: 'contoso', customerText: { text: 'Be {{customer.tone}}', mode: 'add' } })
    expect(body.customerName).toBe('Contoso')
    expect(body.parts.at(-1).pieces).toContainEqual({ from: 'value', name: 'tone', text: 'dry' })
  })
})

describe('people of the client', () => {
  it('cannot change customers or their texts', async () => {
    const as = { role: 'client-staff' }
    expect((await call('POST', '/v1/customers', { name: 'X' }, as)).status).toBe(403)
    expect((await call('PATCH', '/v1/customers/contoso', { name: 'X' }, as)).status).toBe(403)
    expect((await call('POST', '/v1/customers/contoso/archive', undefined, as)).status).toBe(403)
    expect((await call('POST', `${TEXTS}/versions`, { text: 'X' }, as)).status).toBe(403)
    expect((await call('PUT', `${TEXTS}/labels/live`, { version: null }, as)).status).toBe(403)
  })
})
