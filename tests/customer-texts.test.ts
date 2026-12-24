/** The versions of a customer's text: draft and live, held for a whole run, and the same words in a replay. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { exit } from '@ap/core'
import { createPgliteDatabase } from '@ap/adapters'
import { migrateAll, type Platform } from '@ap/control-api'
import { PromptService } from '@ap/services'
import { defineComponent } from '@ap/components'
import { basicLib, deploy, miniPlatform, T } from './helpers.ts'

const Text = z.object({ text: z.string() })
const say = defineComponent({
  kind: 'agent', name: 'agents/say', config: z.object({ prompt: z.string() }), input: z.object({ subject: z.string() }), output: Text,
  async run({ input, config, ctx }) {
    return { text: (await ctx.prompt(config.prompt, { subject: input.subject })).text }
  },
})
const letter = defineComponent({
  kind: 'trigger', name: 'triggers/letter', config: z.object({}), input: z.object({ from: z.string(), subject: z.string() }), output: z.object({ from: z.string(), subject: z.string() }),
  async run({ input }) { return input },
})
const check = defineComponent({
  kind: 'review', name: 'reviews/check', config: z.object({}), ports: ['approved', 'rejected'], input: Text, output: Text,
  async run({ input, ctx }) { return exit((await ctx.askHuman({ question: 'Send?', data: input, options: ['approved', 'rejected'] })).decision, input) },
})
const FLOW = `workflow: answers
version: 1
nodes:
  start: { use: triggers/letter }
  draft: { use: agents/say, in: { subject: $.trigger.subject }, config: { prompt: first } }
  check: { use: reviews/check, in: { text: $.nodes.draft.text } }
  final: { use: agents/say, in: { subject: $.trigger.subject }, config: { prompt: last } }
edges:
  - start -> draft
  - draft -> check
  - check.approved -> final
`
const ADDED = '\n\nExtra instructions for this customer:\n'
let p: Platform
let n = 0
const texts = () => p.services.prompts
const start = async (sender = 'ana@contoso.example', subject = 'Desk') => {
  const { runId } = await p.services.ingress.api(T, 'answers', { from: sender, subject }, { requestId: `m-${++n}` })
  await p.worker.drain()
  return runId
}
const approve = async (runId: string) => {
  const r = (await p.services.runs.openReviews(T)).find((x) => x.runId === runId)!
  await p.services.runs.answerReview(T, r.id, { by: 'dana', decision: 'approved' })
  await p.worker.drain()
}
const view = async (runId: string) => {
  const v = (await p.services.runs.get(T, runId))!
  return { v, final: (v.nodes.find((x) => x.nodeId === 'final')?.output as { text: string } | undefined)?.text }
}

beforeAll(async () => {
  p = await miniPlatform([...basicLib, letter, say, check])
  await texts().addVersion(T, 'first', 'Answer {{subject}}', { by: 'dana' })
  await texts().addVersion(T, 'last', 'Finish {{subject}} in a {{customer.tone|friendly}} way', { by: 'dana' })
  await deploy(p, FLOW)
  await p.services.customers.create(T, { name: 'Contoso', match: [{ kind: 'domain', value: 'contoso.example' }], values: { tone: 'dry' } }, 'dana')
  await texts().addCustomerText(T, 'last', 'contoso', { text: 'One, {{customer.tone}}', live: true, by: 'dana' })
})
afterAll(() => p.close())

describe('a run and the text of its customer', () => {
  it('keeps the version and the values it started with over a pause', async () => {
    const id = await start()
    const saved = await texts().addCustomerText(T, 'last', 'contoso', { text: 'Two', by: 'dana' })
    expect(saved).toMatchObject({ version: 2, live: false })
    await texts().setCustomerLabel(T, 'last', 'contoso', 'live', 2, 'dana')
    await p.services.customers.update(T, 'contoso', { values: { tone: 'loud' } }, 'dana')
    await approve(id)
    const { v, final } = await view(id)
    expect(final).toBe(`Finish Desk in a dry way${ADDED}One, dry`)
    expect(v.run).toMatchObject({ customer: 'contoso', customerName: 'Contoso', recognised: { by: 'domain' }, usedCustomerTexts: [{ key: 'last', version: 1, mode: 'add' }] })

    // a replay, also with a prompt typed by hand, uses what the first run used
    const same = await p.engine.replay({ tenantId: T, sourceRunId: id })
    expect((await view(same.runId)).final).toBe(final)
    const typed = await p.engine.replay({ tenantId: T, sourceRunId: id, promptTexts: { last: 'Typed {{customer.tone}}' } })
    expect((await view(typed.runId)).final).toBe(`Typed dry${ADDED}One, dry`)
  })

  it('replaces the prompt when the text says so, and goes back to an older version', async () => {
    await texts().addCustomerText(T, 'last', 'contoso', { text: 'Only this for {{subject}}', mode: 'replace', live: true })
    const a = await start()
    await approve(a)
    expect((await view(a)).final).toBe('Only this for Desk')
    await texts().setCustomerLabel(T, 'last', 'contoso', 'live', 1)
    const b = await start()
    await approve(b)
    expect((await view(b)).final).toBe(`Finish Desk in a loud way${ADDED}One, loud`)
  })

  it('does not fill a place that came in with the message', async () => {
    const id = await start('ana@contoso.example', '{{customer.tone}}')
    const v = (await p.services.runs.get(T, id))!
    expect((v.nodes.find((x) => x.nodeId === 'draft')!.output as { text: string }).text).toBe('Answer {{customer.tone}}')
  })

  it('stops a live run and a test when a value is missing, and runs again once the customer has it', async () => {
    await texts().addVersion(T, 'first', 'Zip {{customer.zip}}', { label: 'live' })
    await deploy(p, FLOW)
    const test = await p.services.ingress.api(T, 'answers', { from: 'n@nobody.example', subject: 'x' }, { requestId: 'zip-test', test: true })
    await p.worker.drain()
    expect((await p.services.runs.get(T, test.runId))!.run).toMatchObject({ status: 'failed', error: expect.stringMatching(/has no customer/) })
    expect((await p.services.runs.get(T, await start('n@nobody.example')))!.run).toMatchObject({ status: 'failed', error: expect.stringMatching(/has no customer/) })
    const id = await start()
    const stopped = (await p.services.runs.get(T, id))!.run
    expect(stopped).toMatchObject({ status: 'failed', error: expect.stringMatching(/no value "zip"/) })
    expect(stopped.error).not.toMatch(/contoso/i)
    await p.services.customers.update(T, 'contoso', { values: { tone: 'loud', zip: '10115' } }, 'dana')
    const again = await p.engine.replay({ tenantId: T, sourceRunId: id })
    expect(((await p.services.runs.get(T, again.runId))!.nodes.find((x) => x.nodeId === 'draft')!.output as { text: string }).text).toBe('Zip 10115')
  })

  it('goes on with the place as written in a text saved before that stopped a live run', async () => {
    await p.root.query('update prompt_versions set needs_values = false where key = $1', ['first'])
    const live = (await p.services.runs.get(T, await start('n@nobody.example')))!
    expect((live.nodes.find((x) => x.nodeId === 'draft')!.output as { text: string }).text).toBe('Zip {{customer.zip}}')
    expect(await texts().preview(T, 'first', {})).toMatchObject({ gaps: { nobody: { missing: ['zip'], stops: false } } })
    expect(await texts().preview(T, 'first', { text: 'Zip {{customer.zip}} now' })).toMatchObject({ gaps: { nobody: { missing: ['zip'], stops: true } } })
  })
})

describe('the preview', () => {
  it('shows the parts in the order the model gets them, and names a value that is missing', async () => {
    const seen = await texts().preview(T, 'last', { customer: 'contoso' })
    expect(seen.parts.map((x) => x.source)).toEqual(['prompt', 'customer'])
    expect(seen.missing).toEqual([])
    expect((await texts().preview(T, 'last', { text: 'A {{customer.zip}}', customer: 'contoso' })).missing).toEqual(['zip'])
  })

  it('says which customers lack a value, and none with a fallback', async () => {
    await p.services.customers.create(T, { name: 'Fabrikam', values: { vat: '7' } }, 'dana')
    expect((await texts().preview(T, 'last', { text: 'VAT {{customer.vat}}' })).gaps).toEqual({ customers: [{ id: 'contoso', name: 'Contoso', missing: ['vat'], stops: true }], nobody: { missing: ['vat'], stops: true } })
    expect((await texts().preview(T, 'last', { text: 'VAT {{customer.vat|none}}' })).gaps).toEqual({ customers: [], nobody: null })
  })

  it('takes a text that is not saved yet', async () => {
    const seen = await texts().preview(T, 'last', { customer: 'contoso', customerText: { text: 'Not saved', mode: 'replace' } })
    expect(seen.parts.map((x) => x.pieces.map((y) => y.text).join('')).join('')).toBe('Not saved')
  })
})

describe('texts from before there were versions', () => {
  it('get numbers by age, and the newest one stays live in the same words', async () => {
    const db = await createPgliteDatabase()
    await migrateAll(db)
    // the table and its rows as the version before left them: no number, and nothing that keeps two live rows apart
    for (const index of ['version', 'live', 'draft']) await db.query(`drop index prompt_layers_${index}`)
    await db.query(`insert into tenants (id, name) values ('old', 'Old') on conflict do nothing`)
    await db.query('delete from schema_migrations where id between 51 and 54')
    await db.query(`insert into prompt_layers (id, tenant_id, key, customer, text, created_at) values
      ('l1', 'old', 'k', 'acme', 'first words', now() - interval '2 days'), ('l2', 'old', 'k', 'acme', 'second words', now() - interval '1 day')`)
    await migrateAll(db)
    const [t] = await new PromptService(db).customerTexts('old', { key: 'k', customer: 'acme' })
    expect(t).toMatchObject({ live: 2, draft: null })
    expect(t!.versions.map((v) => [v.version, v.text, v.mode, v.live, v.needsValues])).toEqual([[2, 'second words', 'add', true, false], [1, 'first words', 'add', false, false]])
    await db.close()
  })
})
