import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { ConflictError, NotFoundError } from '@ap/core'
import { messagePayload } from '@ap/ports'
import { STAGING_LABELS } from '@ap/runtime'
import type { BundleRecord } from '@ap/services'
import type { Platform } from './platform.ts'

/**
 * Practice on a run that waits: answer as the customer, or let the time pass. It is for demos and for learning, and it
 * is refused unless every system the workflow reaches is a stand-in, so nobody can push on a run that talks to a real
 * customer. The reply takes the same way in as an email from a mailbox.
 */
export const PracticeBody = z.discriminatedUnion('do', [
  z.object({ do: z.literal('time') }),
  z.object({
    do: z.literal('reply'),
    body: z.string().max(100_000),
    subject: z.string().max(1000).optional(),
    /** Left out: the address that was asked. */
    from: z.string().max(320).optional(),
    /** An out of office note. */
    automatic: z.boolean().optional(),
    /** `content` is base64. */
    attachments: z.array(z.object({ filename: z.string().min(1).max(255), contentType: z.string().max(255), content: z.string() })).max(10).optional(),
  }),
])

const STAND_INS = ['pglite', 'fake']

interface PracticeRun { id: string; bundleId: string | null; label: string; mode: string; status: string; workflow: string }

/** Whether every connection of the run's workflow, and of the workflows it starts, is a stand-in. */
export async function onlyStandIns(p: Platform, tenant: string, run: PracticeRun): Promise<boolean> {
  const bundle = run.bundleId ? await p.services.deployments.get(tenant, run.bundleId) : undefined
  return !!bundle && run.mode !== 'replay' && standsInFor(p, tenant, bundle, run.label, new Set())
}

/** A box that may open any connection counts for all of the workspace. */
async function standsInFor(p: Platform, tenant: string, bundle: BundleRecord, label: string, seen: Set<string>): Promise<boolean> {
  seen.add(bundle.workflow)
  const boxes = await p.componentsOf(tenant, bundle)
  // a tool from outside is reached through a source and not through a connection
  if (JSON.stringify([bundle.ir, bundle.tuning]).includes('mcp.')) return false
  const names: (string | undefined)[] = []
  for (const [id, n] of Object.entries(bundle.ir.nodes)) {
    const box = boxes.get(n.use)
    if (!box || box.tools?.some((t) => t.startsWith('mcp.'))) return false
    const given = { ...n.config, ...bundle.tuning.nodeConfig[id] }
    const config = (box.config.safeParse(given).data ?? given) as Record<string, unknown>
    if (box.name === 'flow/run-workflow' && !seen.has(String(config.workflow))) {
      // a run on live may get the version that is tried on a part of them
      for (const on of label === 'live' ? ['live', 'canary'] : [label]) {
        const next = await p.services.deployments.resolveLabel(tenant, String(config.workflow), on, '')
        if (next && !(await standsInFor(p, tenant, next, label, seen))) return false
      }
    }
    for (const c of box.connections ?? []) names.push(c.startsWith('config.') ? String(config[c.slice(7)] ?? '') : c)
  }
  const env = STAGING_LABELS.includes(label) ? 'staging' : 'live'
  const known = (await p.services.connections.list(tenant)).filter((c) => c.env === env)
  const standsIn = (name: string) => STAND_INS.includes(known.find((c) => c.name === name)?.kind ?? '')
  return names.every((n) => (n === '*' ? known.every((c) => STAND_INS.includes(c.kind)) : !!n && standsIn(n)))
}

export async function practice(p: Platform, tenant: string, runId: string, what: z.infer<typeof PracticeBody>, actor: string): Promise<{ runId: string }> {
  const view = await p.services.runs.get(tenant, runId, { summary: true })
  if (!view) throw new NotFoundError('run not found')
  if (!(await onlyStandIns(p, tenant, view.run))) throw new ConflictError('this run reaches a real system, so nothing can be made up for it. Practice works where every connection is a stand-in')
  const done = what.do === 'time' ? await letTimePass(p, tenant, runId) : await reply(p, tenant, view.run, what)
  await p.root.forTenant(tenant).query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenant, actor, `run.practice.${what.do}`, runId, JSON.stringify({ runId: done.runId })])
  return done
}

async function letTimePass(p: Platform, tenant: string, runId: string) {
  if (!(await p.services.waits.passTime(tenant, runId))) throw new ConflictError('this run does not wait for anything that ends by itself')
  return { runId }
}

async function reply(p: Platform, tenant: string, run: PracticeRun, what: Extract<z.infer<typeof PracticeBody>, { do: 'reply' }>) {
  const [asked] = await p.root.forTenant(tenant).query(`select message_key, payload, private_payload from run_messages where run_id = $1 and direction = 'out' order by created_at desc limit 1`, [run.id])
  const sent = asked && messagePayload(tenant, asked, p.engineDeps.executionKey)
  if (!sent) throw new ConflictError('this run has not asked anybody by email')
  const id = randomUUID()
  const r = await p.services.ingress.takeMail(tenant, {
    messageId: `<practice-${id}@example.test>`, inReplyTo: sent.messageId,
    from: what.from ?? sent.to.split(', ')[0], subject: what.subject ?? `Re: ${sent.subject}`, body: what.body, automatic: what.automatic,
    attachments: what.attachments?.map((a) => ({ filename: a.filename, contentType: a.contentType, data: new Uint8Array(Buffer.from(a.content, 'base64')) })),
  }, { workflow: run.workflow, dedupeKey: `email:practice:${id}`, label: run.label, test: run.mode === 'test' })
  return { runId: r.runId }
}
