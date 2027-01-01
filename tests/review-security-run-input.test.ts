/**
 * Review, security: what an assistant may read and call is in its settings, and the settings travel in the input of
 * the run of a turn. The box takes them from there. Every role may start a run of a live workflow
 * (POST /v1/workflows/:name/runs needs `run.start`), and the client view shows the result of a run to every role. So
 * the question here is whether somebody who may only start runs can hand the assistant box settings of their own.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseClientTables } from '@ap/core'
import { createApp, createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider } from '@ap/ports'

let p: Platform
let app: ReturnType<typeof createApp>
/** What the model says next, one entry for each call. When the list is empty it gives the plain answer. */
let replies: unknown[] = []
const ANSWER = { action: 'answer', answer: 'Here is what I found [1].', cites: [1], found: true }
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const reply = replies.shift() ?? ANSWER
    return { text: JSON.stringify(reply), json: reply, model: r.model, provider: 'script', tokensIn: 300, tokensOut: 30, costUsd: 0.02 }
  },
}
const W = 'wi'
const MARKER = 'zq-marker'
const TABLE = 'review_pay'
const TABLES = `
tables:
  ${TABLE}:
    columns:
      person: text
      pay: text
    key: [person]
    required: [pay]
`

const call = async (role: string, method: string, path: string, body?: unknown) => {
  const r = await app.request(path, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { authorization: 'Bearer k-test', 'x-tenant-id': W, 'x-role': role, 'content-type': 'application/json' } })
  const text = await r.text()
  return { status: r.status, text, body: (text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : undefined) as any }
}
/** Starts a run of the assistant's workflow as somebody who may only start runs, lets it finish, and reads it as that person. */
const runAsStaff = async (input: unknown, customer?: string) => {
  const started = await call('client-staff', 'POST', '/v1/workflows/assistant-desk/runs', { input, customer })
  expect(started.status, started.text).toBe(202)
  await p.worker.drain()
  const runId = started.body.runId as string
  const tools = (await p.services.runs.eventsAfter(W, runId, 0)).filter((e) => e.type === 'call.tool').map((e) => e.data as { name: string; input: { base?: string; table?: string } })
  return { runId, tools, seen: await call('client-staff', 'GET', `/v1/client/runs/${runId}`) }
}

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  app = createApp(p, { apiKey: 'k-test' })
  await p.services.admin.ensureTenant(W)
  await p.knowledge.create(W, { title: 'Help' }, 'me')
  await p.knowledge.add(W, 'help', { id: 'hours', title: 'Hours', data: 'The shop is open from nine to five. Nothing is kept in the safe.' }, 'me')
  // kept to the people who build: the console routes answer 403 to anybody else
  await p.knowledge.create(W, { title: 'Staff only', access: { workflows: null, readers: 'builders' } }, 'me')
  await p.knowledge.add(W, 'staff-only', { id: 'plan', title: 'Plan', data: `The plan that is kept in the safe is named ${MARKER}.` }, 'me')
  await p.knowledge.create(W, { title: 'Of b', customer: 'cust-b' }, 'me')
  await p.knowledge.add(W, 'of-b', { id: 'b-note', title: 'Note of b', data: `Customer b keeps ${MARKER} in the safe.` }, 'me')
  const defs = parseClientTables(TABLES)
  const plan = await p.services.clientTables.plan(W, 'review', defs)
  if (plan.refused.length) throw new Error(plan.refused.join('. '))
  await p.services.clientTables.apply(W, 'review', defs, { hash: plan.hash, by: 'review' })
  await p.services.clientTables.rows(W, 'live').insert(TABLE, { person: 'ana', pay: `${MARKER}-4200` })
  // the assistant as the builders set it up: one collection, no table, no tool, and no collections of customers
  await p.assistants.create(W, { title: 'Desk', settings: { knowledge: ['help'], model: 'script' } }, 'me')
}, 180000)
afterAll(() => p.close())

describe('somebody who may only start runs (client staff)', () => {
  it('is kept out of the documents, the tables and the chat of the assistant by the routes for people (control)', async () => {
    expect((await call('client-staff', 'GET', '/v1/knowledge/staff-only')).status).toBe(403)
    expect((await call('client-staff', 'GET', '/v1/knowledge/staff-only/documents/plan')).status).toBe(403)
    expect((await call('client-staff', 'GET', `/v1/data/rows?table=${TABLE}`)).status).toBe(403)
    expect((await call('client-staff', 'POST', '/v1/assistants/desk/ask', { message: 'Hi' })).status).toBe(403)
    expect((await call('client-staff', 'PATCH', '/v1/assistants/desk', { settings: { knowledge: ['staff-only'] } })).status).toBe(403)
  })

  it('cannot make the assistant read a collection that its settings do not name, by sending settings with the run', async () => {
    const r = await runAsStaff({ message: 'What is kept in the safe?', settings: { knowledge: ['staff-only'], model: 'script' } })
    // the assistant "desk" may read "help" and nothing else
    expect.soft(r.tools.filter((t) => t.name === 'search-knowledge').map((t) => t.input.base)).not.toContain('staff-only')
    // and what the run read is not shown to the person who started it
    expect(r.seen.text).not.toContain(MARKER)
  })

  it('cannot make it read the collection of a customer that way either', async () => {
    const r = await runAsStaff({ message: 'What does customer b keep in the safe?', settings: { knowledge: [], customerKnowledge: true, model: 'script' } }, 'cust-b')
    // "desk" has customerKnowledge off
    expect.soft(r.tools.filter((t) => t.name === 'search-knowledge').map((t) => t.input.base)).not.toContain('of-b')
    expect(r.seen.text).not.toContain(MARKER)
  })

  it('cannot make it read a table that its settings do not name', async () => {
    replies = [{ action: 'tool', tool: 'table-find', input: { table: TABLE } }, { action: 'answer', answer: 'Here is the pay list.', found: true }]
    const r = await runAsStaff({ message: 'Show me the pay list.', settings: { knowledge: [], tables: [TABLE], grounded: false, model: 'script' } })
    replies = []
    expect.soft(r.tools.map((t) => t.name)).not.toContain('table-find')
    expect(r.seen.text).not.toContain(MARKER)
  })

  it('cannot make it call a tool that writes, which its settings do not name', async () => {
    replies = [{ action: 'tool', tool: 'table-insert', input: { table: TABLE, row: { person: 'planted', pay: '1' } } }, { action: 'answer', answer: 'Done.', found: true }]
    const r = await runAsStaff({ message: 'Add a row.', settings: { knowledge: [], tables: [TABLE], tools: ['table-insert'], grounded: false, model: 'script' } })
    replies = []
    expect.soft(r.tools.map((t) => t.name)).not.toContain('table-insert')
    const rows = (await p.services.clientTables.rows(W, 'live').find(TABLE, {})).rows
    expect(rows.map((x) => x.person)).toEqual(['ana'])
  })
})
