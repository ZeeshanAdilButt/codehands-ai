import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parseWorkflowYaml } from '@ap/core'
import type { RawEmail } from '@ap/ports'
import { addClaimTable } from '@ap/blueprints'
import { FakeMailbox, createPgliteDatabase } from '@ap/adapters'
import { FakeErpApi, defaultPrompts, seedErp } from '@ap/components'
import { GUEST_ACTOR, GUEST_WORKSPACE } from '@ap/services'
import type { Platform } from './platform.ts'

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url))
export const WORKFLOW_FILE = join(repoRoot, 'blueprints', 'order-intake', 'workflow.yaml')
export const EMAIL_DIR = join(repoRoot, 'blueprints', 'order-intake', 'fixtures')

export function loadEmails(): RawEmail[] {
  return readdirSync(EMAIL_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => JSON.parse(readFileSync(join(EMAIL_DIR, f), 'utf8')) as RawEmail)
}

const standIns = new WeakMap<Platform, ReturnType<typeof makeDemoSystems>>()
/** The stand-in ERP (database and order API). Instances live in this process, so a restarted process registers them again. One is enough for every workspace. */
export function registerDemoSystems(p: Platform) {
  if (!standIns.has(p)) standIns.set(p, makeDemoSystems(p))
  return standIns.get(p)!
}

async function makeDemoSystems(p: Platform) {
  const erp = await createPgliteDatabase()
  await seedErp(erp)
  const erpApi = new FakeErpApi()
  p.registerDatabase('erp-main', erp)
  p.registerHttp('erp-api-main', erpApi)
  return { erp, erpApi }
}

/**
 * Sets one tenant up for the order intake workflow: prompts, models, a read-only ERP database, an ERP order
 * API (both fakes), a policy, budgets, an email source, and a bundle from workflow.yaml labelled live.
 */
export async function seedOrderIntake(p: Platform, tenantId = 'demo-shop', o: { workflowFile?: string; name?: string } = {}) {
  const s = p.services
  await s.admin.ensureTenant(tenantId, o.name ?? 'Demo shop')
  for (const [key, text] of Object.entries(defaultPrompts)) await s.prompts.addVersion(tenantId, key, text, { by: 'seed', note: 'first version', label: 'live' })
  await s.admin.upsertModel(tenantId, { name: 'fake-fast', provider: 'fake', inputPerMTok: 0.25, outputPerMTok: 1.25 })
  await s.admin.upsertModel(tenantId, { name: 'fake-reader', provider: 'fake', inputPerMTok: 3, outputPerMTok: 15, fallback: 'fake-fast' })

  const { erp, erpApi } = await registerDemoSystems(p)
  await s.connections.upsert(tenantId, { name: 'erp', env: 'live', kind: 'pglite', settings: { instance: 'erp-main' }, readOnly: true, rateLimitPerMin: 600 })
  await s.connections.upsert(tenantId, { name: 'erp-api', env: 'live', kind: 'fake', settings: { instance: 'erp-api-main' }, readOnly: false, rateLimitPerMin: 120 })

  await addClaimTable(p, tenantId, 'order-intake', 'orders_done')

  await s.policy.set(tenantId, 'order-intake', { id: 'big-orders-need-review', component: 'actions/*', when: { path: 'order.total', gt: 10000 }, then: 'review', message: 'Orders above 10,000 need a person to approve them first' })
  await s.budgets.set(tenantId, 'run', { maxCostUsd: 0.5, maxSteps: 200, maxSeconds: 300 })
  await s.budgets.set(tenantId, 'tenant-day', { maxCostUsd: 5 })
  await s.ingress.defineSource(tenantId, { name: 'orders-mailbox', kind: 'email', workflow: 'order-intake', settings: { mailbox: 'orders@demo.example' } })

  const bundle = await p.deployWorkflow(tenantId, readFileSync(o.workflowFile ?? WORKFLOW_FILE, 'utf8'), { by: 'seed' })
  return { tenantId, bundle, erp, erpApi }
}

/**
 * Makes the workspace that guests look at (`AP_GUEST_LOGIN=1`): the order intake workflow with stand-in models and a
 * stand-in ERP, so nothing in it is real, costs money or reaches another system. Runs at every start.
 */
export async function prepareGuest(p: Platform): Promise<void> {
  if (!p.accounts.guestOn) return
  try {
    if (!(await p.accounts.workspace(GUEST_WORKSPACE)))
      await p.accounts.createWorkspace({ id: GUEST_WORKSPACE, name: 'Sample shop' }, GUEST_ACTOR).catch(async (e) => {
        if (!(await p.accounts.workspace(GUEST_WORKSPACE))) throw e // else another server that starts now was first
      })
    if (!(await p.accounts.guestWorkspaceIsOurs())) return p.log.warn('guests are not let in: a person made a workspace with the name that is meant for them', { workspace: GUEST_WORKSPACE })
    await registerDemoSystems(p)
    // the workflow goes live last, so a first start that was cut off half way is done again
    if (!(await p.services.deployments.labels(GUEST_WORKSPACE, 'order-intake')).live) await seedOrderIntake(p, GUEST_WORKSPACE, { name: 'Sample shop' })
    await refreshGuestSamples(p)
  } catch (error) {
    p.log.error('the sample workspace for guests could not be made', { error }) // the server is there for its own people first
  }
}

const RENEW_AFTER_DAYS = 5
/** Guests see the last 7 days, so the sample orders come in again when the last ones are 5 days old. */
export async function refreshGuestSamples(p: Platform): Promise<void> {
  if (!p.accounts.guestOn || !(await p.accounts.guestWorkspaceIsOurs())) return
  const db = p.root.forTenant(GUEST_WORKSPACE)
  const mails = loadEmails()
  const [{ n: recent } = { n: 0 }] = await db.query(`select count(*)::int as n from runs where created_at > now() - make_interval(days => $1)`, [RENEW_AFTER_DAYS])
  if (recent >= mails.length) return
  for (const r of await db.query(`select id from runs where status = 'waiting' and created_at <= now() - make_interval(days => $1)`, [RENEW_AFTER_DAYS])) await p.services.runs.cancel(GUEST_WORKSPACE, r.id)
  // the day is part of the message id, so two processes that do this at once start each order only once
  const day = new Date().toISOString().slice(0, 10)
  const mailbox = new FakeMailbox()
  // and part of the order numbers, else each order would be a repeat of the one from the last time
  const numbered = (text: string) => text.replace(/\bPO-\d+/g, (n) => `${n}${day.replaceAll('-', '')}`)
  mailbox.deliver(...mails.map((m) => ({
    ...m, messageId: `${day}-${m.messageId}`, subject: numbered(m.subject), body: numbered(m.body),
    attachments: m.attachments?.map((x) => (typeof x.data === 'string' ? { ...x, data: numbered(x.data) } : x)),
  })))
  await p.services.ingress.pollMailbox(GUEST_WORKSPACE, 'orders-mailbox', mailbox)
}
