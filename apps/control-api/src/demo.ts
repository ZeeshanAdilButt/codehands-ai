import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { parseWorkflowYaml } from '@ap/core'
import type { RawEmail } from '@ap/ports'
import { createPgliteDatabase } from '@ap/adapters'
import { FakeErpApi, defaultPrompts, seedErp } from '@ap/components'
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

/** The stand-in ERP (database and order API). Instances live in this process, so a restarted process registers them again. */
export async function registerDemoSystems(p: Platform) {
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
export async function seedOrderIntake(p: Platform, tenantId = 'demo-shop', o: { workflowFile?: string } = {}) {
  const s = p.services
  await s.admin.ensureTenant(tenantId, 'Demo shop')
  for (const [key, text] of Object.entries(defaultPrompts)) await s.prompts.addVersion(tenantId, key, text, { by: 'seed', note: 'first version', label: 'live' })
  await s.admin.upsertModel(tenantId, { name: 'fake-fast', provider: 'fake', inputPerMTok: 0.25, outputPerMTok: 1.25 })
  await s.admin.upsertModel(tenantId, { name: 'fake-reader', provider: 'fake', inputPerMTok: 3, outputPerMTok: 15, fallback: 'fake-fast' })

  const { erp, erpApi } = await registerDemoSystems(p)
  await s.connections.upsert(tenantId, { name: 'erp', env: 'live', kind: 'pglite', settings: { instance: 'erp-main' }, readOnly: true, rateLimitPerMin: 600 })
  await s.connections.upsert(tenantId, { name: 'erp-api', env: 'live', kind: 'fake', settings: { instance: 'erp-api-main' }, readOnly: false, rateLimitPerMin: 120 })

  await s.policy.set(tenantId, 'order-intake', { id: 'big-orders-need-review', component: 'actions/*', when: { path: 'order.total', gt: 10000 }, then: 'review', message: 'Orders above 10,000 need a person to approve them first' })
  await s.budgets.set(tenantId, 'run', { maxCostUsd: 0.5, maxSteps: 200, maxSeconds: 300 })
  await s.budgets.set(tenantId, 'tenant-day', { maxCostUsd: 5 })
  await s.ingress.defineSource(tenantId, { name: 'orders-mailbox', kind: 'email', workflow: 'order-intake', settings: { mailbox: 'orders@demo.example' } })

  const bundle = await p.deployWorkflow(tenantId, readFileSync(o.workflowFile ?? WORKFLOW_FILE, 'utf8'), { by: 'seed' })
  return { tenantId, bundle, erp, erpApi }
}
