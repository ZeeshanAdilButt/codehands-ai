import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import { PlatformError } from '@ap/core'
import { HttpError } from '../apps/control-api/src/context.ts'
import { mayOpen, mountKnowledge } from '../apps/control-api/src/knowledge-routes.ts'

/** The routes for versions, access and the test bench, called as the console calls them. No model is asked. */
const T = 'office'
let p: Platform
let app: ReturnType<typeof createApp>
const call = async (method: string, path: string, body?: unknown, role = 'agency-builder') => {
  const res = await app.request(path, { method, headers: { 'x-tenant-id': T, 'x-role': role, authorization: 'Bearer sekret', 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const at = '/v1/knowledge/desk'

beforeAll(async () => {
  p = await createPlatform({})
  await p.services.admin.ensureTenant(T, 'Office')
  app = createApp(p, { apiKey: 'sekret' })
})
afterAll(() => p.close())

describe('a collection over the API', () => {
  it('is made with its customer, its access and its details, and gives them back', async () => {
    const made = await call('POST', '/v1/knowledge', { title: 'Desk', name: 'desk', customer: 'northwind', details: { owner: 'Front desk' } })
    expect(made.status).toBe(201)
    expect(made.body).toMatchObject({ name: 'desk', customer: 'northwind', access: { workflows: null, readers: 'everyone' }, details: { owner: 'Front desk' }, api: false })
    const set = await call('PATCH', at, { customer: null, access: { workflows: ['answer'], readers: 'builders' }, details: { owner: 'Front desk', language: 'en' }, api: true })
    expect(set.status).toBe(200)
    const got = await call('GET', at)
    expect(got.body).toMatchObject({ customer: null, access: { workflows: ['answer'], readers: 'builders' }, details: { owner: 'Front desk', language: 'en' }, api: true })
    // one part alone leaves the others
    expect((await call('PATCH', at, { access: { readers: 'everyone' } })).body).toMatchObject({ access: { workflows: ['answer'], readers: 'everyone' }, api: true })
    expect((await call('GET', '/v1/knowledge')).body[0]).toMatchObject({ name: 'desk', access: { workflows: ['answer'], readers: 'everyone' }, api: true })
    // what is not one of the words is refused
    expect((await call('PATCH', at, { access: { readers: 'nobody' } })).status).toBe(400)
    expect((await call('PATCH', at, { details: { owner: 7 } })).status).toBe(400)
    expect((await call('PATCH', at, { details: Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`k${i}`, 'v'])) })).status).toBe(400)
  })

  it('saves the new search settings and gives them back', async () => {
    const set = await call('PATCH', at, { settings: { search: { methods: ['exact', 'terms'], least: 0.4, rerankMode: 'pick' } } })
    expect(set.body.settings.search).toMatchObject({ methods: ['exact', 'terms'], least: 0.4, rerankMode: 'pick' })
    expect((await call('GET', at)).body.settings.search).toMatchObject({ methods: ['exact', 'terms'], least: 0.4, rerankMode: 'pick' })
    const back = await call('PATCH', at, { settings: { search: { methods: ['keyword', 'fuzzy'], least: null, rerankMode: 'sort' } } })
    expect(back.body.settings.search).toMatchObject({ methods: ['keyword', 'fuzzy'], rerankMode: 'sort' })
    expect(back.body.settings.search).not.toHaveProperty('least')
    for (const search of [{ least: 1.5 }, { least: -0.1 }, { rerankMode: 'both' }, { methods: ['guess'] }]) expect((await call('PATCH', at, { settings: { search } })).status).toBe(400)
  })

  it('keeps the earlier contents of a document, shows one and brings it back', async () => {
    const first = await call('POST', `${at}/documents`, { id: 'hours', title: 'Hours', data: 'The desk is open from 9 to 5.', details: { 'valid from': '2026-01-01' } })
    expect(first.status).toBe(201)
    expect(first.body).toMatchObject({ id: 'hours', version: 1, details: { 'valid from': '2026-01-01' }, status: 'ready' })
    const second = await call('POST', `${at}/documents`, { id: 'hours', title: 'Hours', data: 'The desk is open from 8 to 6.' })
    expect(second.body).toMatchObject({ version: 2, details: { 'valid from': '2026-01-01' } })
    expect(second.body.sha256).not.toBe(first.body.sha256)
    expect((await call('PATCH', `${at}/documents/hours`, { details: { 'valid from': '2026-07-01' } })).status).toBe(200)
    expect((await call('GET', at)).body.documentList[0]).toMatchObject({ id: 'hours', version: 2, details: { 'valid from': '2026-07-01' }, status: 'ready' })

    const list = await call('GET', `${at}/documents/hours/versions`)
    expect(list.body.map((v: any) => [v.version, v.current, v.characters])).toEqual([[2, true, 29], [1, false, 29]])
    expect(list.body[1].sha256).toBe(first.body.sha256)
    expect((await call('GET', `${at}/documents/hours/versions/1`)).body).toMatchObject({ version: 1, current: false, text: 'The desk is open from 9 to 5.' })
    expect((await call('GET', `${at}/documents/hours/versions/2`)).body).toMatchObject({ version: 2, current: true, text: 'The desk is open from 8 to 6.' })
    for (const n of ['7', 'x', '0', '1.5']) expect((await call('GET', `${at}/documents/hours/versions/${n}`)).status).toBe(404)
    expect((await call('GET', `${at}/documents/nothing/versions`)).status).toBe(404)

    expect((await call('POST', `${at}/documents/hours/versions/2/restore`)).status).toBe(400)
    expect((await call('POST', `${at}/documents/hours/versions/9/restore`)).status).toBe(404)
    const restored = await call('POST', `${at}/documents/hours/versions/1/restore`)
    expect(restored.status).toBe(200)
    expect(restored.body).toMatchObject({ id: 'hours', version: 3, sha256: first.body.sha256 })
    expect((await call('POST', `${at}/search`, { question: 'open desk' })).body.passages[0].text).toContain('9 to 5')
    expect((await call('GET', `${at}/documents/hours/versions`)).body.map((v: any) => v.version)).toEqual([3, 2, 1])
  })

  it('indexes one document or the whole collection again', async () => {
    await call('POST', `${at}/documents`, { id: 'post', title: 'Post', data: 'Post is collected at 4.' })
    const one = await call('POST', `${at}/reindex`, { document: 'hours' })
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject({ documents: 1, passages: 1, changed: 0, context: null, vectors: null, warnings: [] })
    expect((await call('POST', `${at}/reindex`, {})).body).toMatchObject({ documents: 2, passages: 2, changed: 0 })
    // a call with no body at all means the whole collection too
    expect((await call('POST', `${at}/reindex`)).body).toMatchObject({ documents: 2 })
    expect((await call('POST', `${at}/reindex`, { document: 'nothing' })).status).toBe(404)
    expect((await call('POST', '/v1/knowledge/nothing/reindex', {})).status).toBe(404)
  })

  it('runs the test bench, keeps a run when asked and lists the runs', async () => {
    const terms = { search: { methods: ['terms'], take: 1, least: 0.5 } }
    expect((await call('POST', `${at}/bench`, { a: terms, b: terms })).status).toBe(400) // no questions yet
    await call('POST', `${at}/questions`, { question: 'desk open', documents: ['hours'] })
    await call('POST', `${at}/questions`, { question: 'post collected', documents: ['post'] })
    await call('POST', `${at}/questions`, { question: 'parking garage', documents: [] })
    // side B may hand over two passages and takes any passage with one of three words
    const run = await call('POST', `${at}/bench`, { a: terms, b: { chunk: { by: 'document' }, search: { methods: ['terms'], take: 2, least: 0.3 } } })
    expect(run.status).toBe(200)
    expect(run.body).toMatchObject({ id: null, a: { passages: 2, recall: 1, mrr: 1, silent: 1, modelCalls: 0, embeddedTokens: 0 }, b: { passages: 2, recall: 1, mrr: 1, chunk: { by: 'document' } }, better: { a: 0, b: 0, same: 3 } })
    expect(run.body.questions.map((x: any) => [x.question, x.a.rank, x.b.rank, x.better])).toEqual([['desk open', 1, 1, 'same'], ['post collected', 1, 1, 'same'], ['parking garage', null, null, 'same']])
    expect((await call('GET', `${at}/bench`)).body).toEqual([])
    const saved = await call('POST', `${at}/bench`, { a: terms, b: terms, save: true })
    expect(saved.body).toMatchObject({ id: 1, by: expect.any(String) })
    const runs = await call('GET', `${at}/bench`)
    expect(runs.body).toHaveLength(1)
    expect(runs.body[0]).toEqual(saved.body)

    const meaning = await call('POST', `${at}/bench`, { a: terms, b: { search: { methods: ['meaning'] } } })
    expect(meaning.status).toBe(400)
    expect(meaning.body.error).toMatch(/Side B asks for search by meaning, and this collection has no embedding model/)
    for (const body of [{ a: terms }, { a: terms, b: { search: { take: 0 } } }, { a: terms, b: { chunk: { by: 'lines' } } }]) expect((await call('POST', `${at}/bench`, body)).status).toBe(400)
  })

  it('asks for the right permission on each new route', async () => {
    // a person of the client reads nothing of the knowledge base, and changes nothing
    for (const [method, path] of [
      ['GET', `${at}/documents/hours/versions`], ['GET', `${at}/documents/hours/versions/1`], ['POST', `${at}/documents/hours/versions/1/restore`],
      ['POST', `${at}/reindex`], ['POST', `${at}/bench`], ['GET', `${at}/bench`],
    ] as const) for (const role of ['client-admin', 'client-staff']) expect([path, (await call(method, path, method === 'POST' ? {} : undefined, role)).status]).toEqual([path, 403])
    expect((await call('GET', `${at}/documents/hours/versions`, undefined, 'agency-owner')).status).toBe(200)
  })

  it('keeps a collection for builders to the roles that may build', async () => {
    // Today every role that may read the platform may also build, so over HTTP nobody who passes the gate is refused.
    // The rule itself is checked here, and the routes are shown to still answer a builder.
    expect(mayOpen({ readers: 'everyone' }, 'client-staff')).toBe(true)
    expect(mayOpen({ readers: 'builders' }, 'client-staff')).toBe(false)
    expect(mayOpen({ readers: 'builders' }, 'client-admin')).toBe(false)
    expect(mayOpen({ readers: 'builders' }, 'agency-builder')).toBe(true)
    expect(mayOpen({ readers: 'builders' }, 'agency-owner')).toBe(true)
    expect(mayOpen({ readers: 'builders' }, 'a role that is not one')).toBe(false)
    await call('PATCH', at, { access: { readers: 'builders' } })
    for (const [method, path, body] of [
      ['GET', at], ['GET', `${at}/documents/hours`], ['POST', `${at}/documents/hours/preview`, { by: 'size', size: 400, overlap: 0 }], ['GET', `${at}/questions`],
      ['GET', `${at}/documents/hours/versions`], ['GET', `${at}/documents/hours/versions/1`], ['GET', `${at}/bench`],
    ] as const) expect([path, (await call(method, path, body)).status]).toEqual([path, 200])
    // a base that is not there is still "not found", not "not for you"
    expect((await call('GET', '/v1/knowledge/nothing/bench')).status).toBe(404)
  })

  it('has that rule in every route that reads a collection', async () => {
    // The same routes without the gate in front of them, so that a role that may not build reaches the handlers. No such
    // role passes the gate today. This shows that each read route asks the rule itself, for the day one does.
    type E = { Variables: { tenant: string; role: string; actor: string } }
    const bare = new Hono<E>()
    bare.use('*', async (c, next) => { c.set('tenant', T); c.set('role', c.req.header('x-role')!); c.set('actor', 'test'); await next() })
    bare.onError((e, c) => c.json({ error: e.message }, e instanceof HttpError ? e.status : e instanceof PlatformError ? ({ not_found: 404, conflict: 409, bad_request: 400 } as const)[e.kind] : 500))
    mountKnowledge(bare, p, { t: (c) => c.get('tenant'), json: async (c, schema) => schema.parse(await c.req.json().catch(() => ({}))) })
    const ask = async (method: string, path: string, role: string, body?: unknown) => {
      const res = await bare.request(path, { method, headers: { 'x-role': role, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      return { status: res.status, body: await res.json() }
    }
    const reads = [
      ['GET', at], ['GET', `${at}/documents/hours`], ['POST', `${at}/documents/hours/preview`, { by: 'size', size: 400, overlap: 0 }], ['GET', `${at}/questions`],
      ['GET', `${at}/documents/hours/versions`], ['GET', `${at}/documents/hours/versions/1`], ['GET', `${at}/bench`],
    ] as const
    expect((await call('GET', at)).body.access.readers).toBe('builders')
    for (const [method, path, body] of reads) {
      for (const role of ['client-staff', 'client-admin']) {
        const r = await ask(method, path, role, body)
        // the refusal is the same sentence for each route, with nothing of the collection in it
        expect([path, r.status, r.body]).toEqual([path, 403, { error: 'This collection of documents is open to builders only.' }])
      }
      expect([path, (await ask(method, path, 'agency-builder', body)).status]).toEqual([path, 200])
    }
    expect((await ask('GET', '/v1/knowledge/nothing', 'client-staff')).status).toBe(404)
    await call('PATCH', at, { access: { readers: 'everyone' } })
    for (const [method, path, body] of reads) expect([path, (await ask(method, path, 'client-staff', body)).status]).toEqual([path, 200])
  })
})
