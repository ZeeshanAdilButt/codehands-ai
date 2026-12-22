import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { platformFor, seedBlueprint, runBlueprintCase, type Platform } from '@ap/control-api'
import { parse as parseYaml } from 'yaml'
import { caseSchema } from '@ap/blueprints'
import { renderCases } from '@ap/builder'
import { leaveSpecWithPaths } from '../packages/builder/test/leave-fixture.ts'
import leave from './e2e/leave-requests/index.ts'

/**
 * End to end: the leave-requests workflow exactly as Ask AI generated it (workflow.yaml copied unchanged), run in the
 * real engine through ingress, the queue, the harness, the review path and the outcome. BambooHR, the HR mailbox and
 * the model are stand-ins, so nothing leaves the machine.
 */
let p: Platform
let fakes: Record<string, any>
const T = 'demo'
const caseNamed = (start: string) => leave.cases.find((c) => c.name.startsWith(start))!
const run = (start: string) => runBlueprintCase(p, leave, T, caseNamed(start))
const mailsTo = (to: string) => fakes.mail.at('/send').filter((r: any) => r.body.to === to).map((r: any) => r.body)

beforeAll(async () => {
  p = await platformFor(leave)
  fakes = (await seedBlueprint(p, leave, T)).fakes
  await p.root.forTenant(T).query('insert into recording_policies (tenant_id, policy) values ($1, $2::jsonb)', [T, JSON.stringify({ disabled: ['email'] })])
})
afterAll(() => p.close())

describe('leave requests, end to end', () => {
  it('approves short annual leave by itself, records it and tells the employee', async () => {
    const r = await run('Short annual leave')
    expect(r.problems).toEqual([])
    const rec = fakes.bamboo.timeOff.find((t: any) => t.employeeId === 'E101')
    expect(rec.body).toEqual({ start: '2027-01-11', end: '2027-01-13', type: 'annual', status: 'approved', approvedBy: 'automatic' })
    expect(mailsTo('sara.ahmed@company.example').map((m: any) => m.subject)).toContain('Your leave request is approved')
  })

  it('waits for the manager on unpaid leave, then records who approved it', async () => {
    const c = caseNamed('Unpaid leave')
    const started = await runBlueprintCase(p, leave, T, { ...c, answers: [], expect: { ...c.expect, status: 'waiting', path: undefined } })
    expect(started.status).toBe('waiting')
    expect(fakes.bamboo.timeOff.some((t: any) => t.employeeId === 'E102')).toBe(false)
    const open = (await p.services.runs.openReviews(T)).find((x) => x.runId === started.runId)!
    await p.services.runs.answerReview(T, open.id, { decision: 'approved', by: 'nadia.ali@company.example' })
    await p.worker.drain()
    expect((await p.services.runs.get(T, started.runId))!.run.status).toBe('finished')
    expect(fakes.bamboo.timeOff.find((t: any) => t.employeeId === 'E102').body.approvedBy).toBe('nadia.ali@company.example')
  })

  it('sends long leave to the manager', async () => {
    expect((await run('Long annual leave')).problems).toEqual([])
  })

  it('records nothing when the manager rejects, and tells the employee', async () => {
    const before = fakes.bamboo.timeOff.length
    expect((await run('The manager rejects')).problems).toEqual([])
    expect(fakes.bamboo.timeOff.length).toBe(before)
    expect(mailsTo('lina.park@company.example').map((m: any) => m.subject)).toContain('Your leave request was not approved')
  })

  it('asks for the missing details after looking twice, and never calls BambooHR', async () => {
    const calls = fakes.bamboo.requests.length
    const r = await run('Missing dates')
    expect(r.problems).toEqual([])
    const view = (await p.services.runs.get(T, r.runId))!
    expect(view.events.some((e) => e.type === 'node.retried' && e.nodeId === 'read_request')).toBe(true)
    expect(fakes.bamboo.requests.length).toBe(calls)
    expect(mailsTo('tom.reyes@company.example')[0].subject).toBe('Your leave request needs a few more details')
  })

  it('tells HR when BambooHR is down', async () => {
    fakes.bamboo.down = true
    try {
      expect((await run('BambooHR down')).problems).toEqual([])
    } finally {
      fakes.bamboo.down = false
    }
    expect(mailsTo('hr@company.example')[0].subject).toMatch(/BambooHR did not answer/)
  })

  it('turns down leave the balance does not cover, without asking the manager', async () => {
    const before = fakes.bamboo.timeOff.length
    expect((await run('Not enough balance')).problems).toEqual([])
    expect(fakes.bamboo.timeOff.length).toBe(before)
    expect(mailsTo('omar.khan@company.example').map((m: any) => m.text)).toContain("You don't have enough leaves")
  })

  it('runs the cases the generator writes from the interview, and every one passes', async () => {
    // the generator, not a person, writes these: paths checked against the arrows, review answers and status worked out
    const file = parseYaml(renderCases(leaveSpecWithPaths())) as { cases: unknown[] }
    const cases = file.cases.map((c) => caseSchema.parse(c))
    expect(cases.filter((c) => typeof c.expect === 'object').length).toBe(6)
    // a fresh platform: a case name is the request id, and the cases above already used these names
    const q = await platformFor(leave)
    try {
      const f = (await seedBlueprint(q, leave, T)).fakes
      for (const c of cases) {
        f.bamboo.down = c.name.startsWith('BambooHR down')
        const r = await runBlueprintCase(q, leave, T, c)
        expect(r.problems, c.name).toEqual([])
      }
    } finally {
      await q.close()
    }
  })

  it('gives the same result every time: every case, twice, on two fresh platforms', async () => {
    const once = async () => {
      const q = await platformFor(leave)
      try {
        const f = (await seedBlueprint(q, leave, T)).fakes
        const out = []
        for (const c of leave.cases) {
          f.bamboo.down = c.name.startsWith('BambooHR down')
          const r = await runBlueprintCase(q, leave, T, c)
          const view = (await q.services.runs.get(T, r.runId))!
          out.push({ name: c.name, status: r.status, path: r.path, outputs: view.nodes.map((n) => [n.nodeId, n.port, n.output]) })
        }
        return { out, timeOff: f.bamboo.timeOff.map((t: any) => t.body), mails: f.mail.records.map((m: any) => m.body) }
      } finally {
        await q.close()
      }
    }
    const a = await once()
    const b = await once()
    expect(b).toEqual(a)
  })
})
