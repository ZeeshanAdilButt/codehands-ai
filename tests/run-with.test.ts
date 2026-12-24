import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { LOCAL_MODELS, parseWorkflowYaml, PlanLimitReached } from '@ap/core'
import type { ModelProvider } from '@ap/ports'
import { BoxClock } from '@ap/runtime'
import { createPlatform } from '@ap/control-api'

const TENANT = 'run-with-test'
const YAML = `
workflow: sort-mail
nodes:
  email:
    use: triggers/email
    config: { mailbox: orders }
  kind:
    use: routes/classify
    config: { prompt: route.kind, classes: [order, other], tries: 2, model: fake-fast }
    in: { subject: $.trigger.subject, body: $.trigger.body }
edges:
  - email -> kind
`
const MAIL = { messageId: 'm1', from: 'buyer@acme.test', subject: 'New order', body: '2 mugs' }

/** A program on this computer, played by a function. */
class Program implements ModelProvider {
  name = 'codex'
  calls: string[] = []
  fail?: Error
  supports = (m: string) => m === LOCAL_MODELS.codex
  async generate(req: { model: string }) {
    this.calls.push(req.model)
    if (this.fail) throw this.fail
    const json = { label: 'order', reason: 'it asks for mugs' }
    return { text: JSON.stringify(json), json, model: req.model, provider: this.name, tokensIn: 10, tokensOut: 5, costUsd: 0, billing: 'plan' as const }
  }
}

let p: Awaited<ReturnType<typeof createPlatform>>
const program = new Program()
let choice: string | undefined
let first: string

const run = async (messageId: string) => {
  const { runId } = await p.services.ingress.api(TENANT, 'sort-mail', { ...MAIL, messageId })
  await p.worker.drain()
  return (await p.services.runs.get(TENANT, runId))!
}

beforeAll(async () => {
  p = await createPlatform({ extraProviders: [program], runWith: () => choice, fakeModel: () => ({ label: 'other', reason: 'made up' }) })
  await p.services.admin.ensureTenant(TENANT)
  await p.services.prompts.addVersion(TENANT, 'route.kind', 'Classify: {{subject}} {{body}} {{classes}}', { label: 'live' })
  first = (await p.services.deployments.createBundle(TENANT, { workflow: 'sort-mail', ir: parseWorkflowYaml(YAML) })).id
  await p.services.deployments.setLabel(TENANT, 'sort-mail', 'live', first)
}, 120_000)
afterAll(() => p?.close())

describe('what a deployment runs with', () => {
  it('a new choice leaves what is live alone, and practice answers stay practice answers', async () => {
    choice = LOCAL_MODELS.codex
    const r = await run('a')
    expect(program.calls).toEqual([])
    expect(r.run.answeredBy).toEqual(['fake-fast'])
  })

  it('moves live only when asked, says who answered, and rolls back', async () => {
    const d = p.services.deployments
    expect(await d.runLabelsWith(TENANT, ['live'], LOCAL_MODELS.codex, { by: 'owner' })).toEqual({ moved: ['sort-mail'], failed: [] })
    const r = await run('b')
    expect(r.run.status).toBe('finished')
    expect(program.calls).toEqual([LOCAL_MODELS.codex])
    expect(r.run).toMatchObject({ answeredBy: [LOCAL_MODELS.codex], costUsd: 0 })
    expect(r.run.tokens).toBe(15)

    const [now] = await d.labelled(TENANT, ['live'])
    expect(now).toMatchObject({ runWith: LOCAL_MODELS.codex })
    expect((await d.compare(TENANT, 'sort-mail', first, now!.bundleId)).runWith).toEqual({ from: null, to: LOCAL_MODELS.codex })
    // a prompt change keeps what the deployment runs with, whatever is chosen now
    choice = undefined
    expect((await d.retune(TENANT, now!.bundleId, {})).tuning.runWith).toBe(LOCAL_MODELS.codex)
    expect((await d.retune(TENANT, first, {})).tuning.runWith).toBeUndefined()
  })

  it('a reached limit fails the step in plain words: no second try, and never a made-up answer', async () => {
    program.calls = []
    program.fail = new PlanLimitReached('The limit of your ChatGPT plan is reached. Try again at 5:10 PM.')
    try {
      const r = await run('c')
      expect(r.run.status).toBe('failed')
      expect(r.run.error).toMatch(/limit of your ChatGPT plan is reached/)
      expect(program.calls).toHaveLength(1)
      expect(r.run.answeredBy).toEqual([LOCAL_MODELS.codex])
    } finally {
      program.fail = undefined
    }
  })

  it('a deployment that names a program this server does not have says so', async () => {
    const q = await createPlatform({ fakeModel: () => ({ label: 'other' }) })
    try {
      await q.services.admin.ensureTenant(TENANT)
      await q.services.prompts.addVersion(TENANT, 'route.kind', 'Classify: {{body}}', { label: 'live' })
      const b = await q.services.deployments.createBundle(TENANT, { workflow: 'sort-mail', ir: parseWorkflowYaml(YAML), tuning: { runWith: LOCAL_MODELS.codex } })
      await q.services.deployments.setLabel(TENANT, 'sort-mail', 'live', b.id)
      const { runId } = await q.services.ingress.api(TENANT, 'sort-mail', MAIL)
      await q.worker.drain()
      const r = (await q.services.runs.get(TENANT, runId))!
      expect(r.run.status).toBe('failed')
      expect(r.run.error).toMatch(/computer/)
    } finally {
      await q.close()
    }
  }, 120_000)
})

describe('the time of a box', () => {
  it('stands still while the box waits in line', () => {
    vi.useFakeTimers()
    try {
      const over = vi.fn()
      const c = new BoxClock(1000, over)
      c.start()
      vi.advanceTimersByTime(600)
      c.waiting(true)
      c.waiting(true)
      vi.advanceTimersByTime(60_000)
      c.waiting(false)
      vi.advanceTimersByTime(60_000)
      expect(over).not.toHaveBeenCalled()
      c.waiting(false)
      vi.advanceTimersByTime(399)
      expect(over).not.toHaveBeenCalled()
      vi.advanceTimersByTime(1)
      expect(over).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})
