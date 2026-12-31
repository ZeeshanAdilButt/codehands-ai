import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ComponentRegistry, parseWorkflowYaml, type ComponentDef } from '@ap/core'
import type { Blueprint, BlueprintCase } from '@ap/blueprints'
import { createRegistry } from '@ap/components'
import { createPlatform, type Platform, type PlatformOptions } from './platform.ts'

/** The shared library plus the components one blueprint adds. */
export function registryFor(bp: Blueprint, extra: ComponentDef[] = []): ComponentRegistry {
  const r = createRegistry()
  for (const c of [...bp.components, ...extra]) if (!r.has(c.name)) r.register(c)
  return r
}

/**
 * One fake model for a platform that hosts every blueprint: each blueprint's model plays only the prompts it knows,
 * so the first one that does not answer "I do not know this prompt" wins. A prompt that none of them knows, as in a
 * workflow someone just made, gets an answer in the shape it asked for. Nothing leaves the machine.
 */
export function combinedFakeModel(handlers: Blueprint['fakeModel'][]): Blueprint['fakeModel'] {
  return async (req) => {
    // a workflow's own copy of a prompt is called `<workflow>.<prompt>`, and is answered as the prompt it was copied from
    const key = req.meta?.promptKey
    const copied = key && /^[^.:]+\.(.+\..+)$/.exec(key)?.[1]
    for (const ask of copied ? [req, { ...req, meta: { ...req.meta, promptKey: copied } }] : [req]) {
      for (const h of handlers) {
        const r = await h(ask)
        if (!(r && typeof r === 'object' && /does not know this prompt/.test(String((r as any).error ?? '')))) return allowed(r, req.schema) ? r : practiceAnswer(req.schema)
      }
    }
    return req.schema ? practiceAnswer(req.schema) : 'This is a practice answer. Choose a real model on this step for a real one.'
  }
}

interface Shape { type?: string | string[]; enum?: unknown[]; const?: unknown; default?: unknown; properties?: Record<string, Shape>; required?: string[]; items?: Shape; anyOf?: Shape[]; oneOf?: Shape[]; minimum?: number; maximum?: number; minItems?: number }

/** False when an answer picks something that is not on the list it was given: a blueprint's model only knows its own classes. */
function allowed(answer: unknown, schema: unknown): boolean {
  if (!answer || typeof answer !== 'object') return true
  const fields = (schema as Shape | undefined)?.properties ?? {}
  return Object.entries(fields).every(([k, s]) => !s.enum || !(k in answer) || s.enum.includes((answer as Record<string, unknown>)[k]))
}

/** A made-up answer that fits a schema, always the same one, so a new workflow runs through before a real model is chosen. */
export function practiceAnswer(schema: unknown): unknown {
  const s = (schema ?? {}) as Shape
  if (s.const !== undefined) return s.const
  if (s.enum?.length) return s.enum[0]
  if (s.default !== undefined) return s.default
  const either = s.anyOf ?? s.oneOf
  if (either?.length) return practiceAnswer(either[0])
  const type = Array.isArray(s.type) ? s.type[0] : s.type
  if (type === 'object' || s.properties) return Object.fromEntries(Object.entries(s.properties ?? {}).map(([k, v]) => [k, practiceAnswer(v)]))
  if (type === 'array') return Array.from({ length: Math.max(1, s.minItems ?? 0) }, () => practiceAnswer(s.items))
  // a share such as a confidence, or a plain count
  if (type === 'number' || type === 'integer') return s.maximum === 1 && type === 'number' ? 0.9 : Math.max(s.minimum ?? 1, Math.min(1, s.maximum ?? 1))
  if (type === 'boolean') return true
  if (type === 'null') return null
  return 'Practice answer'
}

/** A platform that plays the blueprint's fake model and knows its components. Nothing leaves the machine. */
export async function platformFor(bp: Blueprint, o: PlatformOptions = {}): Promise<Platform> {
  return createPlatform({ registry: registryFor(bp), fakeModel: bp.fakeModel, worker: { retryInMs: 0 }, ...o })
}

/**
 * Gives a workspace what a blueprint needs to run its sample cases: the models it uses, run budgets, its documents, and its stand-in
 * systems (fake databases and web services that live in this process). Safe to call again: it does nothing when the
 * workspace already has the blueprint's connections, except for a blueprint that shares them with another one and adds
 * only what is missing (`setupAgain`). `dataDir` is where the stand-ins may keep what was written to them.
 */
export async function prepareWorkspaceForBlueprint(p: Platform, bp: Blueprint, tenantId: string, o: { dataDir?: string } = {}): Promise<{ systems: string[] }> {
  const s = p.services
  for (const m of bp.models) await s.admin.upsertModel(tenantId, m)
  if (!(await s.budgets.list(tenantId)).length) await s.budgets.set(tenantId, 'run', { maxCostUsd: 0.5, maxSteps: 400, maxSeconds: 300 })
  for (const k of bp.knowledge) await p.knowledge.ensure(tenantId, k)
  const have = new Set((await s.connections.list(tenantId)).map((c) => c.name))
  const wanted = bp.meta.systems.map((x) => x.name)
  if (!bp.setupAgain && wanted.length && wanted.every((n) => have.has(n))) return { systems: wanted }
  await bp.setup?.(p, tenantId, o)
  return { systems: wanted }
}

/**
 * Makes the stand-in systems of a blueprint again when a connection asks for one that this process does not have, as after
 * a restart. Only the stand-ins: the saved connections, which somebody may have changed since, are left as they are.
 */
export function restoreStandIns(p: Platform, blueprints: Blueprint[]): void {
  const busy = new Map<string, Promise<void>>()
  p.onMissingStandIn(async (instance) => {
    const cut = instance.lastIndexOf(':')
    const [tenantId, name] = [instance.slice(0, cut), instance.slice(cut + 1)]
    // a blueprint with a `restore` keeps its stand-ins on disk and was restored on start
    const bp = cut > 0 ? blueprints.find((b) => b.setup && !b.restore && (b.meta.systems.some((s) => s.name === name) || b.oldSystems?.includes(name))) : undefined
    if (!bp) return
    const key = `${tenantId}|${bp.meta.name}`
    const only = { ...p, services: { ...p.services, connections: { upsert: async () => undefined, list: (t: string) => p.services.connections.list(t) } } } as unknown as Platform
    if (!busy.has(key)) busy.set(key, Promise.resolve(bp.setup!(only, tenantId)).then(() => undefined).finally(() => busy.delete(key)))
    await busy.get(key)
  })
}

/**
 * Sets one tenant up for a blueprint: the first prompts (labelled live), the models, whatever fake systems,
 * connections and policies the blueprint asks for, a run budget, and a bundle of its workflow labelled live.
 */
export async function seedBlueprint(p: Platform, bp: Blueprint, tenantId = 'demo', o: { dataDir?: string } = {}) {
  const s = p.services
  await s.admin.ensureTenant(tenantId, `${bp.meta.title} (demo)`)
  for (const [key, text] of Object.entries(bp.prompts)) await s.prompts.addVersion(tenantId, key, text, { by: 'seed', note: 'first version', label: 'live' })
  for (const m of bp.models) await s.admin.upsertModel(tenantId, m)
  await s.budgets.set(tenantId, 'run', { maxCostUsd: 0.5, maxSteps: 400, maxSeconds: 300 })
  await s.budgets.set(tenantId, 'tenant-day', { maxCostUsd: 5 })
  for (const k of bp.knowledge) await p.knowledge.ensure(tenantId, k)
  const fakes = (await bp.setup?.(p, tenantId, o)) ?? {}
  const ir = parseWorkflowYaml(bp.workflowYaml)
  const bundle = await s.deployments.createBundle(tenantId, { workflow: ir.workflow, ir, codeRef: `blueprint:${bp.meta.name}`, by: 'seed' })
  await s.deployments.promote(tenantId, ir.workflow, bundle.id, 'live', { by: 'seed' })
  return { tenantId, bundle, fakes }
}

/** The path of a case's `$file`, which has to stay inside the folder the case is in, links included. */
function ownFile(dir: string, file: string): string {
  const full = resolve(dir, file)
  const inside = (root: string, path: string) => {
    const rel = relative(root, path)
    return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
  }
  if (!inside(resolve(dir), full) || (existsSync(full) && !inside(realpathSync(dir), realpathSync(full)))) throw new Error(`the sample's file "${file}" is outside its own folder`)
  return full
}

/** Stores every `{ $file }` value of a case input as a file and swaps in `{ filename, contentType, ref }`. */
export async function resolveFiles(p: Platform, bp: { dir: string; meta: { name: string } }, tenantId: string, value: unknown): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveFiles(p, bp, tenantId, v)))
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>
    if (typeof o.$file === 'string') {
      const filename = basename(o.$file)
      const contentType = typeof o.contentType === 'string' ? o.contentType : 'text/plain'
      const ref = `${tenantId}/blueprints/${bp.meta.name}/${filename}`
      const data = readFileSync(ownFile(bp.dir, o.$file))
      await p.documents.put(ref, data, { contentType })
      // a run opens only files that are written down here, as those of a real email are
      await p.root.forTenant(tenantId).query('insert into documents (tenant_id, key, filename, content_type, size) values ($1,$2,$3,$4,$5) on conflict do nothing', [tenantId, ref, filename, contentType, data.length])
      return { filename, contentType, ref }
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(o)) out[k] = await resolveFiles(p, bp, tenantId, v)
    return out
  }
  return value
}

export interface CaseResult {
  name: string
  ok: boolean
  problems: string[]
  runId: string
  status: string
  path: string[]
}

/** Runs one case through the queue, answers its reviews in order, and compares the run with what the case expects. */
export async function runBlueprintCase(p: Platform, bp: Blueprint, tenantId: string, c: BlueprintCase): Promise<CaseResult> {
  const input = await resolveFiles(p, bp, tenantId, c.input ?? {})
  const runId = bp.start ? await bp.start(p, tenantId, c, input) : (await p.services.ingress.api(tenantId, bp.meta.name, input, { requestId: `${bp.meta.name}:${c.name}` })).runId
  await p.worker.drain()
  for (const a of c.answers) {
    const open = (await p.services.runs.openReviews(tenantId)).find((r) => r.runId === runId)
    if (!open) break
    await p.services.runs.answerReview(tenantId, open.id, a, { voter: a.by })
    await p.worker.drain()
  }
  const view = (await p.services.runs.get(tenantId, runId))!
  const path = view.nodes.map((n) => n.nodeId)
  const problems: string[] = []
  if (view.run.status !== c.expect.status) problems.push(`status is ${view.run.status}, expected ${c.expect.status}${view.run.error ? ` (${view.run.error})` : ''}`)
  if (c.expect.path && JSON.stringify(c.expect.path) !== JSON.stringify(path)) problems.push(`boxes ran as ${path.join(' > ')}, expected ${c.expect.path.join(' > ')}`)
  for (const [key, want] of Object.entries(c.expect.outputs)) {
    const [nodeId, ...rest] = key.split('.')
    const last = [...view.nodes].reverse().find((n) => n.nodeId === nodeId)
    let cur: any = last?.output
    for (const seg of rest) cur = cur === null || cur === undefined ? undefined : cur[seg]
    if (JSON.stringify(cur) !== JSON.stringify(want)) problems.push(`${key} is ${JSON.stringify(cur)}, expected ${JSON.stringify(want)}`)
  }
  return { name: c.name, ok: problems.length === 0, problems, runId, status: view.run.status, path }
}

/**
 * Seeds a fresh in-memory platform, runs every case of the blueprint, and returns the score (passed / total).
 * A blueprint's setup may return a `cleanup` function (for temporary folders); it is called at the end.
 */
export async function runBlueprintTests(bp: Blueprint, o: { keep?: (p: Platform, fakes: Record<string, any>, tenantId: string, results: CaseResult[]) => Promise<void> } = {}) {
  const p = await platformFor(bp)
  let fakes: Record<string, any> = {}
  try {
    const seed = await seedBlueprint(p, bp)
    fakes = seed.fakes
    const results: CaseResult[] = []
    for (const c of bp.cases) results.push(await runBlueprintCase(p, bp, seed.tenantId, c))
    await o.keep?.(p, seed.fakes, seed.tenantId, results)
    const passed = results.filter((r) => r.ok).length
    return { blueprint: bp.meta.name, passed, total: results.length, score: results.length ? passed / results.length : 1, results }
  } finally {
    await fakes.cleanup?.()
    await p.close()
  }
}
