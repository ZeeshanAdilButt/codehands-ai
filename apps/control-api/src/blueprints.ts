import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { BadRequestError, ComponentRegistry, parseWorkflowYaml, stableStringify, type ComponentDef } from '@ap/core'
import type { Blueprint, BlueprintCase } from '@ap/blueprints'
import { assistantPractice, assistantPrompts, createRegistry, isPracticeAnswer } from '@ap/components'
import { CHUNK_WAYS, RERANK_MODES, SEARCH_METHODS, STRICTNESS } from '@ap/documents'
import type { AdminTurnView, CustomerTurnView } from '@ap/ports'
import { conversationFor, viewFor } from '@ap/services'
import { createPlatform, type Platform, type PlatformOptions } from './platform.ts'

/** The shared library plus the components one blueprint adds. */
export function registryFor(bp: Blueprint, extra: ComponentDef[] = []): ComponentRegistry {
  const r = createRegistry()
  for (const c of [...bp.components, ...extra]) if (!r.has(c.name)) r.register(c)
  return r
}

/** A stand-in model says this when a prompt is not one it plays. */
const declined = (r: unknown): boolean => !!r && typeof r === 'object' && /does not know this prompt/.test(String((r as { error?: unknown }).error ?? ''))

/**
 * One fake model for a platform that hosts every blueprint: each blueprint's model plays only the prompts it knows,
 * so the first one that does not answer "I do not know this prompt" wins. A prompt that none of them knows, as in a
 * workflow someone just made, gets an answer in the shape it asked for. Nothing leaves the machine.
 *
 * The turns of an assistant all come with the same prompt keys, whichever assistant asks. So a blueprint's model
 * answers only the turns it scripted and declines the others (see `chatModel` in blueprints/_kit.ts), and a practice
 * answer of the stand-in model is held back until every model was asked: a blueprint later in the list may know the turn.
 */
export function combinedFakeModel(handlers: Blueprint['fakeModel'][]): Blueprint['fakeModel'] {
  return async (req) => {
    // a workflow's own copy of a prompt is called `<workflow>.<prompt>`, and is answered as the prompt it was copied from
    const key = req.meta?.promptKey
    const copied = key && /^[^.:]+\.(.+\..+)$/.exec(key)?.[1]
    let practice: unknown
    for (const ask of copied ? [req, { ...req, meta: { ...req.meta, promptKey: copied } }] : [req]) {
      for (const h of handlers) {
        const r = await h(ask)
        if (declined(r)) continue
        if (isPracticeAnswer(r)) {
          practice ??= r
          continue
        }
        return allowed(r, req.schema) ? r : practiceAnswer(req.schema)
      }
    }
    practice ??= assistantPractice(req)
    if (practice) return practice
    return req.schema ? practiceAnswer(req.schema) : 'This is a practice answer. Choose a real model on this step for a real one.'
  }
}

/** A blueprint's model, with the practice answers of the stand-in model for the turns of an assistant that it did not script. */
export function withAssistantPractice(model: Blueprint['fakeModel']): Blueprint['fakeModel'] {
  return async (req) => {
    const r = await model(req)
    return declined(r) ? assistantPractice(req) ?? r : r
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
  return createPlatform({ registry: registryFor(bp), fakeModel: withAssistantPractice(bp.fakeModel), worker: { retryInMs: 0 }, ...o })
}

// ---- what a blueprint sets up besides its workflow: collections of documents and chat assistants ----

/** What these functions read of a blueprint besides its lists: its name. A client folder with `knowledge.yaml` and `assistants.yaml` is set up through them too (folder-setup.ts). */
type Named = { meta: { name: string } }

const ChunkShape = z.object({ by: z.enum(CHUNK_WAYS), size: z.number().int().min(100).max(8000), overlap: z.number().int().min(0).max(2000) }).partial().strict()
const SearchShape = z.object({
  methods: z.array(z.enum(SEARCH_METHODS)).min(1), take: z.number().int().min(1).max(20), candidates: z.number().int().min(1).max(200), perDocument: z.number().int().min(1).max(20),
  strictness: z.enum(STRICTNESS), least: z.number().min(0).max(1), rerank: z.string().trim().min(1).max(200).nullable(), rerankMode: z.enum(RERANK_MODES),
}).partial().strict()
/** The settings a blueprint may give a collection: the same names and limits as the settings route takes, and no embedding model. */
const KnowledgeShape = z.object({ chunk: ChunkShape.optional(), search: SearchShape.optional() }).strict()

/** The settings of one knowledge entry of a blueprint, checked. A wrong name or value stops the setup with words that name the place. */
export function blueprintKnowledgeSettings(bp: Named, k: Blueprint['knowledge'][number]): z.infer<typeof KnowledgeShape> | undefined {
  if (!k.settings) return undefined
  const r = KnowledgeShape.safeParse(k.settings)
  if (!r.success) throw new BadRequestError(`blueprint ${bp.meta.name}: the settings of the collection "${k.name}" are not right: ${r.error.issues.map((i) => `${i.path.join('.') || 'settings'}: ${i.message}`).join('; ')}`)
  // a blueprint cannot choose an embedding model (that needs a key of the workspace), and without one this way of searching is silently left out
  if (r.data.search?.methods?.includes('meaning')) throw new BadRequestError(`blueprint ${bp.meta.name}: the collection "${k.name}" asks for search by meaning, which needs an embedding model that only the workspace can choose. Take "meaning" out of its methods.`)
  return r.data
}

/**
 * Makes the collections of documents of a blueprint that the workspace does not have yet, each with its settings,
 * its access, its documents and its questions for the test bench. One that is there is left as it is: a person may
 * have changed it. Gives the names of the ones it made.
 */
export async function seedBlueprintKnowledge(p: Platform, bp: Named & Pick<Blueprint, 'knowledge'>, tenantId: string): Promise<string[]> {
  const made: string[] = []
  for (const k of bp.knowledge) {
    // checked also when the collection is there already, so a wrong blueprint.yaml is told every time
    const settings = blueprintKnowledgeSettings(bp, k)
    if (await p.knowledge.ensure(tenantId, { name: k.name, title: k.title, documents: k.documents, questions: k.questions, ...(settings ? { settings } : {}), ...(k.access ? { access: k.access } : {}), ...(k.customer ? { customer: k.customer } : {}), ...(k.api === undefined ? {} : { api: k.api }) })) made.push(k.name)
  }
  return made
}

/** Whether every value a blueprint names is what the saved settings have already. */
function covers(have: unknown, want: unknown): boolean {
  if (want && typeof want === 'object' && !Array.isArray(want)) return !!have && typeof have === 'object' && Object.entries(want).every(([k, v]) => covers((have as Record<string, unknown>)[k], v))
  return stableStringify(have) === stableStringify(want)
}

const usesAssistantBox = (bp: Blueprint) => bp.assistants.length > 0 || bp.componentsUsed.includes('agents/assistant')

/**
 * The first version of each prompt of the assistant box, for a workspace that has none: the text the blueprint
 * brings in its `prompts/` folder, else the one of the platform. A key that has versions is left alone.
 */
export async function seedAssistantPrompts(p: Platform, bp: Named & Pick<Blueprint, 'prompts'>, tenantId: string, by: string) {
  for (const [key, text] of Object.entries(assistantPrompts)) {
    if (!(await p.services.prompts.versions(tenantId, key)).length) await p.services.prompts.addVersion(tenantId, key, bp.prompts[key] ?? text, { by, note: bp.prompts[key] ? `from the ${bp.meta.name} blueprint` : 'first version', label: 'live' })
  }
}

export interface SeededAssistants {
  made: string[]
  /** Only with `update`: the ones whose title, workflow or named settings were put back to what the blueprint says. */
  updated: string[]
  /** Not made, with the reason: the workflow it names is not live in this workspace yet, or (with `soft`) the assistant service refused it. */
  waiting: { name: string; why: string }[]
  /** Only with `keepRemoved`, and only when there is one: the ones that were not made because a person removed them from this workspace. */
  removed?: string[]
}

/**
 * Makes the chat assistants of a blueprint through the assistant service, so every rule of that service holds (the
 * name, the collections it may be saved with, the workflow that has to be live). Safe to run again: an assistant
 * that is there is left alone, or, with `update`, put back to what the blueprint says where it differs (only the
 * settings the blueprint names; the others stay as a person set them). One whose workflow is not live yet is not
 * made and is named in `waiting`: the next call makes it. With `soft`, an assistant that the service refuses (a
 * collection of its list was removed or shut since) is named in `waiting` too and the call goes on; without it
 * the refusal is thrown. With `keepRemoved`, an assistant that a person removed from the workspace (one of this
 * name that answered with this workflow) is not made again: it is named in `removed`, and it does not wait for
 * anything. Making an assistant of that name by hand ends that. With `leave` nothing is made or changed, for a
 * test run: each one that would have been made is named in `waiting`.
 */
export async function seedBlueprintAssistants(p: Platform, bp: Pick<Blueprint, 'assistants'>, tenantId: string, o: { update?: boolean; by?: string; soft?: boolean; keepRemoved?: boolean; leave?: boolean } = {}): Promise<SeededAssistants> {
  const out: SeededAssistants = { made: [], updated: [], waiting: [] }
  if (!bp.assistants.length) return out
  const by = o.by ?? 'seed'
  const have = new Map((await p.assistants.list(tenantId)).map((a) => [a.name, a]))
  for (const a of bp.assistants) {
    // asked before anything else: a removed assistant whose workflow is not live either is not one that waits
    if (o.keepRemoved && !have.has(a.name) && (await p.assistants.wasRemoved(tenantId, a.name, a.workflow))) {
      ;(out.removed ??= []).push(a.name)
      continue
    }
    const own = a.workflow === `assistant-${a.name}`
    if (!own && !(await p.services.deployments.labels(tenantId, a.workflow)).live) {
      out.waiting.push({ name: a.name, why: `the workflow "${a.workflow}" is not live in this workspace yet` })
      continue
    }
    const cur = have.get(a.name)
    if (o.leave) {
      if (!cur) out.waiting.push({ name: a.name, why: TEST_MAKES_NONE })
      continue
    }
    if (!cur) {
      try {
        await p.assistants.create(tenantId, { name: a.name, title: a.title, settings: a.settings, workflow: a.workflow }, by)
        out.made.push(a.name)
      } catch (e) {
        const kind = (e as { kind?: string })?.kind ?? ''
        // another call made it a moment ago (two tabs, or two screens): it is there, so nothing waits for it
        if (kind === 'conflict' && (await p.assistants.list(tenantId)).some((x) => x.name === a.name && x.workflow === a.workflow)) continue
        if (!o.soft || !['bad_request', 'conflict', 'not_found'].includes(kind)) throw e
        out.waiting.push({ name: a.name, why: (e as Error).message })
      }
    } else if (o.update &&(cur.title !== a.title || cur.workflow !== a.workflow || !covers(cur.settings, a.settings))) {
      await p.assistants.update(tenantId, a.name, { title: a.title, settings: a.settings, ...(cur.workflow === a.workflow ? {} : { workflow: a.workflow }) }, by)
      out.updated.push(a.name)
    }
  }
  return out
}

/** The words for an assistant that a test run did not make. */
export const TEST_MAKES_NONE = 'a test run makes no assistant'

/**
 * The chat assistants of a blueprint as the console makes them, by themselves: the ones the workspace does not have
 * and whose workflow is live. One that the service refuses waits with the reason, and one that a person removed
 * stays removed. `prepareWorkspaceForBlueprint` does this as its last step; a caller that must not set up anything
 * else of the blueprint again asks for this alone. With `leave`, for a test run, none is made and the answer only
 * says which are waiting.
 */
export function prepareBlueprintAssistants(p: Platform, bp: Blueprint, tenantId: string, o: { leave?: boolean } = {}): Promise<SeededAssistants> {
  return seedBlueprintAssistants(p, bp, tenantId, { by: 'blueprint', soft: true, keepRemoved: true, ...o })
}

/**
 * Gives a workspace what a blueprint needs to run its sample cases: the models it uses, run budgets, its documents, and its stand-in
 * systems (fake databases and web services that live in this process). Safe to call again: it does nothing when the
 * workspace already has the blueprint's connections, except for a blueprint that shares them with another one and adds
 * only what is missing (`setupAgain`). `dataDir` is where the stand-ins may keep what was written to them.
 *
 * A collection of documents or a chat assistant that the workspace has already is left as it is. An assistant whose
 * workflow is not live yet is not made by this call: it is made by the first call after the workflow went live.
 * `assistants.waiting` names the ones that were not made, with the reason; nothing is thrown for them.
 *
 * This call runs again and again without a person asking for it (every test run and deploy in the console). So an
 * assistant of the blueprint that a person removed from the workspace stays removed: `assistants.removed` names it.
 * `seedBlueprint`, which sets a workspace up when somebody asks for that, makes it again.
 *
 * `assistants: 'leave'` is for a test run or a try: everything a run needs is set up and no assistant is made,
 * because an assistant is something customers or another product can reach.
 */
export async function prepareWorkspaceForBlueprint(p: Platform, bp: Blueprint, tenantId: string, o: { dataDir?: string; assistants?: 'set-up' | 'leave' } = {}): Promise<{ systems: string[]; assistants: SeededAssistants }> {
  const s = p.services
  for (const m of bp.models) await s.admin.upsertModel(tenantId, m)
  if (!(await s.budgets.list(tenantId)).length) await s.budgets.set(tenantId, 'run', { maxCostUsd: 0.5, maxSteps: 400, maxSeconds: 300 })
  await seedBlueprintKnowledge(p, bp, tenantId)
  if (usesAssistantBox(bp)) await seedAssistantPrompts(p, bp, tenantId, 'blueprint')
  const assistants = await prepareBlueprintAssistants(p, bp, tenantId, { leave: o.assistants === 'leave' })
  const have = new Set((await s.connections.list(tenantId)).map((c) => c.name))
  const wanted = bp.meta.systems.map((x) => x.name)
  if (!bp.setupAgain && wanted.length && wanted.every((n) => have.has(n))) return { systems: wanted, assistants }
  await bp.setup?.(p, tenantId, o)
  return { systems: wanted, assistants }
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
 * connections and policies the blueprint asks for, a run budget, its collections of documents (with their settings,
 * access and bench questions), a bundle of its workflow labelled live, and then its chat assistants.
 *
 * Run again on the same tenant it makes no second collection, question or assistant: a collection that is there is
 * left as it is, and an assistant is put back to what the blueprint says where it differs. The workflow is deployed
 * again and each prompt of the blueprint gets a new version, as before.
 */
export async function seedBlueprint(p: Platform, bp: Blueprint, tenantId = 'demo', o: { dataDir?: string } = {}) {
  const s = p.services
  await s.admin.ensureTenant(tenantId, `${bp.meta.title} (demo)`)
  for (const [key, text] of Object.entries(bp.prompts)) await s.prompts.addVersion(tenantId, key, text, { by: 'seed', note: 'first version', label: 'live' })
  // before the workflow is deployed: a deployment keeps the prompt versions it was made with
  if (usesAssistantBox(bp)) await seedAssistantPrompts(p, bp, tenantId, 'seed')
  for (const m of bp.models) await s.admin.upsertModel(tenantId, m)
  await s.budgets.set(tenantId, 'run', { maxCostUsd: 0.5, maxSteps: 400, maxSeconds: 300 })
  await s.budgets.set(tenantId, 'tenant-day', { maxCostUsd: 5 })
  const knowledge = await seedBlueprintKnowledge(p, bp, tenantId)
  const fakes = (await bp.setup?.(p, tenantId, o)) ?? {}
  const ir = parseWorkflowYaml(bp.workflowYaml)
  const bundle = await s.deployments.createBundle(tenantId, { workflow: ir.workflow, ir, codeRef: `blueprint:${bp.meta.name}`, by: 'seed' })
  await s.deployments.promote(tenantId, ir.workflow, bundle.id, 'live', { by: 'seed' })
  // after the workflow is live: an assistant that names it is refused before
  const assistants = await seedBlueprintAssistants(p, bp, tenantId, { update: true })
  return { tenantId, bundle, fakes, knowledge, assistants }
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

/** One turn of a chat as a case sees it: the answer for each audience, and the conversation as the customer sees it. */
export interface ChatCaseViews {
  customer: CustomerTurnView
  admin: AdminTurnView
  conversation: { id: string; assistant: string; status: string; turns: number; said: CustomerTurnView[] }
}

export interface CaseResult {
  name: string
  ok: boolean
  problems: string[]
  runId: string
  status: string
  path: string[]
  /** Set when the run of the case is one turn of a conversation with an assistant of the blueprint. */
  chat?: ChatCaseViews
}

/**
 * What each audience is shown of the turn that a run answered, read after the answers of the case were given, or
 * nothing when the run is not a turn of a conversation. It goes through `viewFor`, as every route does.
 */
export async function chatViewsOf(p: Platform, tenantId: string, runId: string): Promise<ChatCaseViews | undefined> {
  const turn = await p.assistants.settle(tenantId, runId).catch((e) => {
    if ((e as { kind?: string })?.kind === 'not_found') return undefined
    throw e
  })
  if (!turn) return undefined
  // reading the conversation brings it up to date: the words of a person who answered become a turn
  const c = await p.assistants.conversation(tenantId, turn.conversation)
  const now = c.turns.find((t) => t.id === turn.id) ?? turn
  const seen = conversationFor('customer', c.conversation)
  return {
    customer: viewFor(c.settings, 'customer', now),
    admin: viewFor(c.settings, 'admin', now),
    conversation: { id: seen.id, assistant: seen.assistant, status: seen.status, turns: seen.turns, said: c.turns.map((t) => viewFor(c.settings, 'customer', t)) },
  }
}

/** `path.to.field` of a value. A number is the place in a list, counted from 0. */
function fieldAt(value: unknown, path: string): unknown {
  let cur = value
  for (const seg of path.split('.')) cur = cur === null || cur === undefined ? undefined : (cur as Record<string, unknown>)[seg]
  return cur
}

/** Compares a view with what a case expects of it. An expected null means that the field is not there. */
function viewProblems(what: string, view: unknown, want: Record<string, unknown> | undefined): string[] {
  const problems: string[] = []
  for (const [path, value] of Object.entries(want ?? {})) {
    const got = fieldAt(view, path)
    if (value === null ? got !== undefined && got !== null : stableStringify(got) !== stableStringify(value)) problems.push(`${what}: ${path} is ${JSON.stringify(got)}, expected ${value === null ? 'nothing there' : JSON.stringify(value)}`)
  }
  return problems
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
  // a case that is one turn of a chat: what each audience is shown of it, and the conversation
  const e = c.expect
  const chat = bp.assistants.length || e.customer_view || e.admin_view || e.conversation ? await chatViewsOf(p, tenantId, runId) : undefined
  if (chat) problems.push(...viewProblems('the customer view', chat.customer, e.customer_view), ...viewProblems('the admin view', chat.admin, e.admin_view), ...viewProblems('the conversation', chat.conversation, e.conversation))
  else if (e.customer_view || e.admin_view || e.conversation) problems.push('the case expects the views of a chat turn, and its run is not a turn of a conversation (start it with chatStart from blueprints/_kit.ts)')
  return { name: c.name, ok: problems.length === 0, problems, runId, status: view.run.status, path, ...(chat ? { chat } : {}) }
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
