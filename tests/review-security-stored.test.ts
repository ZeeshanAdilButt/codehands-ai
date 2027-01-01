/**
 * Review, security: what is kept of a conversation and who can read it afterwards. The recording rules of the
 * workspace, the rule of each new table that keeps workspaces apart, and the client view of the run of a turn.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider, ModelRequest } from '@ap/ports'

let p: Platform
let app: ReturnType<typeof createApp>
let play: (req: ModelRequest) => unknown = () => ({})
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const json = play(r)
    return { text: JSON.stringify(json), json, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }
  },
}
const W = 'ws1'
const OTHER = 'ws2'
const ADDRESS = 'lena@home.example'
const PASSAGE = 'The refund of a card fee takes 5 days.'
const answer = (text: string, more: Record<string, unknown> = {}) => ({ action: 'answer', answer: text, found: true, ...more })
const rewrites = (r: ModelRequest) => r.meta?.promptKey === 'assistant.rewrite'
const staff = async (method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: 'Bearer k-test', 'x-tenant-id': W, 'x-role': 'client-staff', 'content-type': 'application/json' } })
  return { status: r.status, text: await r.text() }
}
/** Everything that is kept of a conversation, as the rows have it. */
const kept = async (conversation: string) => JSON.stringify(await p.root.forTenant(W).query('select * from conversation_turns where conversation = $1 order by n', [conversation]))

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  for (const w of [W, OTHER]) await p.services.admin.ensureTenant(w)
  await p.knowledge.create(W, { title: 'Help' }, 'me')
  await p.knowledge.add(W, 'help', { id: 'card', title: 'Card', data: PASSAGE }, 'me')
  await p.assistants.create(W, { title: 'Help', settings: { knowledge: ['help'], model: 'script', instructions: 'Never say the word zq-house-rule.', show: { customer: 'none', admin: 'none' } } }, 'me')
}, 180000)
afterAll(() => p.close())

describe('the recording rules of the workspace, for everything a conversation keeps', () => {
  it('keep an address out of the answer of the assistant and out of the question that was searched', async () => {
    // control: the message of the customer is kept without the address (the builders test this)
    play = (req) => (rewrites(req) ? { question: `How long does the refund of a card fee take for ${ADDRESS}?` } : answer(`I will write to ${ADDRESS}. A card fee is refunded in 5 days [1].`, { cites: [1] }))
    const first = await p.assistants.ask(W, 'help', { message: `My address is ${ADDRESS}. How long does the refund of a card fee take?`, by: 'staff' })
    expect(first.turn.status).toBe('done')
    const c = await p.assistants.conversation(W, first.conversation.id)
    expect(c.turns[0]!.text).not.toContain(ADDRESS)
    // the answer repeats the address, as a model does: the turn of the assistant is kept under the same rules
    expect(await kept(first.conversation.id)).not.toContain(ADDRESS)
    // and not because nothing was kept: the answer is there, with the mark in the place of the address
    expect(c.turns[1]!.text).toBe('I will write to [REDACTED_EMAIL]. A card fee is refunded in 5 days [1].')
    // a follow-up: the model writes the address into the full question, which is kept with the turn
    const next = await p.assistants.ask(W, 'help', { message: 'And how long for a loan fee?', conversation: first.conversation.id, by: 'staff' })
    expect(next.turn.status).toBe('done')
    expect(await kept(first.conversation.id)).not.toContain(ADDRESS)
    expect(next.turn.reply!.question).toBe('How long does the refund of a card fee take for [REDACTED_EMAIL]?')
  })

  it('keep an address out of the words of the person who took over', async () => {
    play = () => answer('It takes 5 days [1].', { cites: [1] })
    const r = await p.assistants.ask(W, 'help', { message: 'I want to talk to a person about the refund of a card fee', by: 'staff' })
    expect(r.conversation.status).toBe('waiting-person')
    const review = (await p.services.runs.openReviews(W)).find((v) => v.runId === r.turn.runId)!
    await p.services.runs.answerReview(W, review.id, { decision: 'approved', changes: { answer: `This is Ana. I have written to ${ADDRESS} about the refund.` }, by: 'ana' })
    await p.worker.drain()
    const c = await p.assistants.conversation(W, r.conversation.id)
    expect(c.turns.at(-1)).toMatchObject({ role: 'person', status: 'done' })
    // the turn of the customer is kept without such a value, and the turn of the person is a turn of the same conversation
    expect(c.turns.at(-1)!.text).not.toContain(ADDRESS)
    expect(c.turns.at(-1)!.text).toBe('This is Ana. I have written to [REDACTED_EMAIL] about the refund.')
  })
})

describe('each new table keeps one workspace from another', () => {
  it('api_keys, api_key_days, knowledge_document_versions and knowledge_bench_runs', async () => {
    const made = await p.apiKeys.create(W, { name: 'k', scopes: ['chat'] }, 'test')
    expect(await p.apiKeys.take(W, made.id)).toBe(true)
    await p.knowledge.add(W, 'help', { id: 'card', title: 'Card', data: `${PASSAGE} Or 6 on a holiday.` }, 'me')
    await p.knowledge.addQuestion(W, 'help', { question: 'How long does the refund of a card fee take?', documents: ['card'] })
    await p.knowledge.bench(W, 'help', { a: {}, b: { search: { take: 2 } }, save: true, by: 'me' })
    const tables = ['api_key_days', 'api_keys', 'knowledge_bench_runs', 'knowledge_document_versions']
    const guarded = await p.root.query(`select relname, relrowsecurity from pg_class where relname = any($1::text[]) order by relname`, [tables])
    expect(guarded.map((t) => [t.relname, t.relrowsecurity])).toEqual(tables.map((t) => [t, true]))
    for (const table of tables) {
      expect((await p.root.forTenant(W).query(`select count(*)::int as n from ${table}`))[0].n, table).toBeGreaterThan(0)
      expect((await p.root.forTenant(OTHER).query(`select count(*)::int as n from ${table}`))[0].n, table).toBe(0)
    }
    // another workspace cannot write a row into this one, count a turn for its key, or change and remove what is there
    await expect(p.root.forTenant(OTHER).query(`insert into api_key_days (tenant_id, key_id, day, turns) values ($1, $2, '2027-01-02', 5)`, [W, made.id])).rejects.toThrow()
    await expect(p.root.forTenant(OTHER).query(`insert into api_keys (id, tenant_id, name, hash, start, created_by) values ('key_planted', $1, 'x', 'x', 'x', 'x')`, [W])).rejects.toThrow()
    await expect(p.root.forTenant(OTHER).query(`insert into knowledge_document_versions (tenant_id, base, document_id, version, title, text) values ($1, 'help', 'card', 9, 'x', 'x')`, [W])).rejects.toThrow()
    expect(await p.root.forTenant(OTHER).query(`update api_keys set revoked_at = null, scopes = '["chat","documents.read"]' where id = $1 returning id`, [made.id])).toEqual([])
    expect(await p.root.forTenant(OTHER).query(`update api_key_days set turns = 0 where key_id = $1 returning key_id`, [made.id])).toEqual([])
    expect(await p.root.forTenant(OTHER).query(`delete from knowledge_document_versions returning version`)).toEqual([])
    // the key of one workspace is not found under the name of another workspace
    expect(await p.apiKeys.check(made.key.replace(`chk_${W}.`, `chk_${OTHER}.`))).toBeUndefined()
    expect(await p.apiKeys.take(OTHER, made.id)).toBe(false)
  })
})

describe('the run of a turn, for somebody who may not open conversations', () => {
  it('does not show the passages, the steps and the settings of the assistant in the client view of runs', async () => {
    play = () => answer('A card fee is refunded in 5 days [1].', { cites: [1] })
    const r = await p.assistants.ask(W, 'help', { message: 'How long does the refund of a card fee take?', customer: 'cust-9', by: 'staff' })
    // control: the routes of conversations are closed to this role, and the assistant shows sources to nobody
    expect((await staff('GET', `/v1/conversations/${r.conversation.id}`)).status).toBe(403)
    expect((await staff('GET', `/v1/runs/${r.turn.runId}`)).status).toBe(403)
    // the client view is open to every role. Its list gives the run of each turn, so nobody has to know an id
    const listed = JSON.parse((await staff('GET', '/v1/client/runs?workflow=assistant-help')).text) as { id: string; customer: string | null }[]
    const mine = listed.find((x) => x.customer === 'cust-9')
    expect(mine?.id).toBe(r.turn.runId)
    const seen = await staff('GET', `/v1/client/runs/${mine!.id}`)
    expect(seen.status).toBe(200)
    // the passage that was found, the steps, and the settings of the assistant with its instructions and its model
    expect.soft(seen.text).not.toContain(PASSAGE)
    expect.soft(seen.text).not.toContain('"steps":[{"kind"')
    expect.soft(seen.text).not.toContain('zq-house-rule')
    expect.soft(seen.text).not.toContain('"model":"script"')
  })
})
