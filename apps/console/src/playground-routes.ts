import { randomUUID } from 'node:crypto'
import type { Hono } from 'hono'
import type { Env } from '@ap/control-api'
import { z } from 'zod'
import { irToGraph, modelsInSpec, modelSpecSchema, type ModelSpec } from '@ap/core'
import { hasRedaction, keepHidden, workingValue } from '@ap/ports'
import type { ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'

interface Sample { id: string; label: string; input: Record<string, unknown>; expected: string }
export interface PlaygroundDeps {
  /** The workspace of this request. */
  TT: () => string
  models: () => Promise<string[]>
  samples: (workflow: string) => Promise<Sample[]>
  /** What the menu calls a workflow. */
  titleOf: (workflow: string) => string
  /** Deploys a draft of a workflow that has none. `documentsAndChat` is what that set up besides the workflow, when it did. */
  makeDraft: (workflow: string) => Promise<{ bundleId: string; documentsAndChat?: unknown; assistantsWaiting?: { name: string; why: string }[] }>
  /**
   * Gives the test systems of the workflow what a run needs. No assistant is made: the ones that are not there are
   * given back with why. `deployed` says that this request has just deployed the draft, and told of the folder's own.
   */
  prepare: (workflow: string, deployed: boolean) => Promise<{ name: string; why: string }[]>
  realSystemsUsed: (ir: unknown, label: string) => Promise<string[]>
  /** Connections the steps name that are not set up for a test. */
  missingSystems: (ir: { nodes: Record<string, { config?: Record<string, unknown> }> }) => Promise<string[]>
  stageInput: (input: Record<string, unknown>) => Promise<Record<string, unknown>>
  /** For a workflow that is the chat of an assistant: the turn to start, with settings the server read. Nothing for any other workflow. Refuses settings in the request. */
  chatTurnOf: (workflow: string, ir: { nodes: Record<string, { use: string }> }, given: Record<string, unknown>) => Promise<ChatTry | undefined>
  /** Its files are on this computer, so the next deploy takes them. */
  fromFolder: (workflow: string) => boolean
  /** The files that hold changes the draft does not have. */
  draftBehind: (workflow: string) => Promise<{ example?: boolean; folder: string; bundleId: string; files: string[]; models: string[] } | null>
}

/** What a test or a try of a chat workflow is started with: one turn, with the settings the server read for it. */
export interface ChatTry {
  input: Record<string, unknown>
  customer?: string
  assistant: string
  /** Where the settings were read: the assistant of the workspace, `assistants.yaml` of the folder, or the blueprint. */
  settingsFrom: 'workspace' | 'folder' | 'blueprint'
}

const Texts = z.record(z.string(), z.string().min(1, 'A prompt cannot be empty.').max(60000))
const Models = z.record(z.string(), modelSpecSchema)
/** What a try changed, as it is kept with the run. */
interface Tried { prompts?: Record<string, string>; nodeConfig?: Record<string, { model?: ModelSpec }>; sample?: string; input?: boolean }

/**
 * The Playground: one input, a workflow, and the prompts and models of its steps to change. A try is a test run with the
 * changes kept in the run itself (`TriedChanges` of the engine), so trying leaves no version behind; Keep makes one.
 */
export function playgroundRoutes(api: Hono<Env>, c: ConsoleContext, d: PlaygroundDeps) {
  const db = () => c.p.root.forTenant(d.TT())
  const deployments = c.p.services.deployments

  const runRow = async (workflow: string, id: string) => {
    const [row] = await db().query('select id, workflow, bundle_id, status, mode, trigger_kind, input, customer, private_input, meta from runs where id = $1', [id])
    if (!row || row.workflow !== workflow) throw new HttpError(404, 'That run was not found in this workflow.')
    return row
  }
  /** The version a try starts from: the one that was asked for, the one of the run, else the draft, else what is live. */
  const versionOf = async (workflow: string, asked?: string | null) => {
    const labels = await deployments.labels(d.TT(), workflow)
    const id = asked ?? labels.draft?.bundleId ?? labels.staging?.bundleId ?? labels.live?.bundleId
    const bundle = id ? await deployments.get(d.TT(), id) : undefined
    if (asked && bundle?.workflow !== workflow) throw new HttpError(404, 'That version is not one of this workflow.')
    return bundle
  }
  type Version = NonNullable<Awaited<ReturnType<typeof versionOf>>>

  /** Every step in the order of the workflow, so the screen can show where the ones to change stand. */
  const flowOf = async (bundle: Version) =>
    irToGraph(bundle.ir, await c.p.componentsOf(d.TT(), bundle)).nodes.sort((a, b) => a.x - b.x || a.y - b.y).map((n) => ({ id: n.id, label: n.label, kind: n.kind as string }))

  /** The steps of a version that have something to try, with the prompts each of them really uses. */
  const usesOf = async (bundle: Version) => {
    const registry = await c.p.componentsOf(d.TT(), bundle)
    // in the order of the workflow, as on the canvas
    const order = irToGraph(bundle.ir, registry).nodes.sort((a, b) => a.x - b.x || a.y - b.y).map((n) => n.id)
    return order.flatMap((id) => {
      const node = bundle.ir.nodes[id]!
      const comp = registry.get(node.use)
      const config = { ...(node.config ?? {}), ...(bundle.tuning.nodeConfig[id] ?? {}) }
      const parsed = comp?.config?.safeParse(config)
      const set = (parsed?.success ? parsed.data : config) as { prompt?: unknown; model?: ModelSpec }
      // a step that names its own prompt does not use the one its component starts with
      const { prompt: own, ...rest } = config as { prompt?: unknown }
      const plain = own === undefined ? undefined : comp?.config?.safeParse(rest)
      const unused = plain?.success ? (plain.data as { prompt?: unknown }).prompt : undefined
      const keys = [...new Set([...(typeof set.prompt === 'string' ? [set.prompt] : []), ...(comp?.prompts ?? []).filter((k) => k === set.prompt || k !== unused)])]
      return keys.length || set.model ? [{ id, label: node.label ?? id, model: set.model ?? null, keys }] : []
    })
  }

  /** Those steps with the text their prompts run with. */
  const stepsOf = async (bundle: Version) => {
    const steps = await usesOf(bundle)
    const texts = new Map<string, { version: number; text: string }>()
    for (const key of new Set(steps.flatMap((s) => s.keys))) {
      const all = await c.p.services.prompts.versions(d.TT(), key)
      const v = all.find((x) => x.id === bundle.tuning.prompts[key]) ?? all.find((x) => x.labels.includes('live')) ?? all[0]
      if (v) texts.set(key, { version: v.version, text: v.text })
    }
    return steps.map(({ keys, ...s }) => ({ ...s, prompts: keys.flatMap((key) => (texts.has(key) ? [{ key, ...texts.get(key)! }] : [])) }))
  }

  /** The other workflows whose draft or live version uses one of these prompts: they share its versions. */
  const sharedWith = async (workflow: string, keys: string[]) => {
    const out: Record<string, string[]> = {}
    if (!keys.length) return out
    const rows = await db().query('select distinct workflow, bundle_id from bundle_labels where workflow <> $1', [workflow])
    for (const r of rows) {
      const other = await deployments.get(d.TT(), r.bundle_id as string)
      if (!other) continue
      // a version pins every prompt of the workspace, so what counts is what its steps use
      const used = new Set((await usesOf(other)).flatMap((s) => s.keys))
      for (const key of keys) if (used.has(key) && !out[key]?.includes(d.titleOf(other.workflow))) (out[key] ??= []).push(d.titleOf(other.workflow))
    }
    return out
  }

  /**
   * An input to fill in with the fields the trigger takes, for a workflow that has no sample yet. An id and a sender are
   * there already: nobody has those at hand, and the run needs them. `needed` are the fields that may not be left out.
   */
  const blankOf = async (bundle: Version): Promise<{ input: Record<string, unknown>; needed: string[] }> => {
    const trigger = Object.values(bundle.ir.nodes).find((n) => n.use.startsWith('triggers/'))
    const shape = trigger && (await c.p.componentsOf(d.TT(), bundle)).get(trigger.use)?.input
    if (!shape) return { input: {}, needed: [] }
    try {
      const schema = z.toJSONSchema(shape, { unrepresentable: 'any', io: 'input' }) as { properties?: Record<string, { type?: string; default?: unknown; enum?: unknown[] }>; required?: string[] }
      const empty: Record<string, unknown> = { string: '', number: 0, integer: 0, boolean: false, array: [], object: {} }
      const needed = schema.required ?? []
      const input = Object.fromEntries(Object.entries(schema.properties ?? {}).flatMap(([k, s]) => {
        const known = s.type !== 'string' || !needed.includes(k) ? undefined : /id$/i.test(k) ? `try-${randomUUID().slice(0, 8)}` : k === 'from' ? 'someone@example.com' : undefined
        const v = s.default ?? s.enum?.[0] ?? known ?? (s.type ? empty[s.type] : undefined)
        return v === undefined ? [] : [[k, v]]
      }))
      return { input, needed }
    } catch {
      return { input: {}, needed: [] }
    }
  }

  const known = async (changes: Record<string, ModelSpec>, bundle: Version) => {
    const names = await d.models()
    for (const [node, spec] of Object.entries(changes)) {
      if (!bundle.ir.nodes[node]) throw new HttpError(400, `This version has no step "${node}".`)
      const missing = modelsInSpec(spec).find((m) => !names.includes(m))
      if (missing !== undefined) throw new HttpError(400, `There is no model called ${missing} in this workspace. Models are listed on the Models screen.`)
    }
    return Object.fromEntries(Object.entries(changes).map(([node, model]) => [node, { model }]))
  }
  const own = async (texts: Record<string, string>, bundle: Version) => {
    const keys = new Set((await stepsOf(bundle)).flatMap((s) => s.prompts.map((p) => p.key)))
    for (const [key, text] of Object.entries(texts)) {
      if (!keys.has(key)) throw new HttpError(400, `This version does not use the prompt "${key}".`)
      if (hasRedaction(text)) throw new HttpError(400, `The text of "${key}" has a marker in it that stands for a hidden value. Type what should stand there.`)
    }
  }

  api.get('/workflows/:name/playground', async (ctx) => {
    const name = ctx.req.param('name')
    const from = ctx.req.query('run')
    const run = from ? await runRow(name, from) : undefined
    const bundle = await versionOf(name, ctx.req.query('version') ?? run?.bundle_id)
    const samples = await d.samples(name)
    const behind = await d.draftBehind(name)
    const tried = run?.meta?.try as Tried | undefined
    const picked = samples.find((s) => s.id === ctx.req.query('sample')) ?? samples[0]
    const steps = bundle ? await stepsOf(bundle) : []
    return ctx.json({
      workflow: name,
      version: bundle?.id ?? null,
      runWith: bundle?.tuning.runWith ?? null,
      steps,
      flow: bundle ? await flowOf(bundle) : [],
      shared: await sharedWith(name, steps.flatMap((s) => s.prompts.map((p) => p.key))),
      blank: bundle && !run && !picked ? await blankOf(bundle) : { input: {}, needed: [] },
      missing: bundle ? await d.missingSystems(bundle.ir) : [],
      models: await d.models(),
      fromFolder: d.fromFolder(name),
      behind: behind && behind.bundleId === bundle?.id ? behind : null,
      samples: samples.map(({ id, label, expected }) => ({ id, label, expected })),
      sample: !run && picked ? { id: picked.id, input: picked.input } : null,
      // values the run page hides stay hidden here too; `run` below puts them back where they were not changed
      run: run ? {
        id: run.id, status: run.status, input: run.input, purged: !!run.meta?.purged,
        prompts: Object.fromEntries(Object.entries(tried?.prompts ?? {}).filter(([, t]) => !hasRedaction(t))),
        models: Object.fromEntries(Object.entries(tried?.nodeConfig ?? {}).flatMap(([id, x]) => (x.model ? [[id, x.model]] : []))),
      } : null,
    })
  })

  /** The first draft of a workflow that has none yet. One that has a version is left as it is. */
  api.post('/workflows/:name/playground/draft', async (ctx) => {
    const name = ctx.req.param('name')
    const bundle = await versionOf(name)
    if (bundle) return ctx.json({ bundleId: bundle.id })
    const made = await d.makeDraft(name)
    return ctx.json({ bundleId: made.bundleId, ...(made.documentsAndChat ? { documentsAndChat: made.documentsAndChat } : {}), ...(made.assistantsWaiting ? { assistantsWaiting: made.assistantsWaiting } : {}) }, 201)
  })

  /** The latest tries of a workflow, with what each of them changed. */
  api.get('/workflows/:name/playground/tries', async (ctx) => {
    const rows = await db().query(
      `select r.id, r.status, r.mode, r.parent_run_id, r.bundle_id, r.cost_usd, r.created_at, r.meta->'try' as tried,
              (select coalesce(sum(n.ms), 0)::int from node_runs n where n.run_id = r.id) as ms
         from runs r where r.workflow = $1 and r.meta->'try' is not null order by r.created_at desc limit 30`,
      [ctx.req.param('name')],
    )
    return ctx.json(rows.map((r) => {
      const t = (r.tried ?? {}) as Tried
      return {
        id: r.id, status: r.status, parentRunId: r.parent_run_id, version: r.bundle_id, costUsd: Number(r.cost_usd ?? 0), ms: r.ms, createdAt: new Date(r.created_at as string).toISOString(),
        prompts: Object.keys(t.prompts ?? {}), models: Object.fromEntries(Object.entries(t.nodeConfig ?? {}).flatMap(([id, x]) => (x.model ? [[id, modelsInSpec(x.model).join(', ')]] : []))),
        input: !!t.input, sample: t.sample ?? null, record: r.mode === 'replay',
      }
    }))
  })

  /**
   * One try. It starts from a sample or from an earlier run, whose hidden values are put back here where the person left
   * them. It is a test run on the test systems, or with `record` a replay whose outside systems answer from that run.
   */
  api.post('/workflows/:name/playground/run', async (ctx) => {
    const name = ctx.req.param('name')
    const b = z.object({
      run: z.string().optional(), sample: z.string().optional(), bundleId: z.string().optional(), input: z.record(z.string(), z.unknown()).optional(),
      prompts: Texts.default({}), models: Models.default({}), record: z.boolean().optional(), allowStaging: z.boolean().optional(),
    }).parse(await ctx.req.json().catch(() => ({})))
    const src = b.run ? await runRow(name, b.run) : undefined
    if (src?.meta?.purged) throw new HttpError(409, 'The data of that run was deleted by the retention rule. Start from a sample or another run.')
    let bundle = await versionOf(name, b.bundleId ?? src?.bundle_id)
    // a try that finds no version deploys the draft first, and its answer says what that set up
    let made: Awaited<ReturnType<typeof d.makeDraft>> | undefined
    if (!bundle) {
      made = await d.makeDraft(name)
      bundle = await versionOf(name, made.bundleId)
    }
    if (!bundle) throw new HttpError(409, 'This workflow has no version to run yet. Deploy it as a draft first.', { refusal: 'cannot-deploy' })
    await own(b.prompts, bundle)
    const nodeConfig = await known(b.models, bundle)

    let input: Record<string, unknown>
    let customer: string | undefined
    let changed = false
    // a try that starts from a turn of a conversation answers with the settings that turn was kept with, never with ones from the request
    let kept: { settings: unknown; assistant: unknown } | undefined
    if (src) {
      const shown = { input: src.input, customer: src.customer }
      const real = workingValue([d.TT(), src.id as string, 'input'], shown, src.private_input as string | null, c.p.engineDeps.executionKey)
      input = (b.input ? keepHidden(b.input, shown.input, real.input) : real.input) as Record<string, unknown>
      changed = !!b.input && JSON.stringify(b.input) !== JSON.stringify(shown.input)
      customer = hasRedaction(real.customer ?? null) ? undefined : real.customer ?? undefined
      const wasTurn = src.trigger_kind === 'chat' || (src.mode === 'replay' && src.meta?.replay?.chatTurn === true)
      if (wasTurn) {
        const stored = real.input as { settings?: unknown; assistant?: unknown }
        if (b.input && b.input.settings !== undefined && JSON.stringify(b.input.settings) !== JSON.stringify((shown.input as { settings?: unknown })?.settings))
          throw new HttpError(400, 'The settings of an assistant are not taken from a request. Change the message only: the try answers with the settings that turn was kept with.', { refusal: 'settings-in-input' })
        kept = { settings: stored.settings, assistant: stored.assistant }
      }
    } else {
      const all = await d.samples(name)
      const s = b.sample ? all.find((x) => x.id === b.sample) : all[0]
      if (b.sample && !s) throw new HttpError(404, 'That sample is not in this workflow any more. Reload the page and pick another.', { refusal: 'no-sample' })
      if (!b.input && !s) throw new HttpError(409, 'There is no sample for this workflow yet. Type an input, or start from one of its runs.', { refusal: 'no-sample' })
      input = b.input ?? s!.input
      changed = !!b.input && !!s && JSON.stringify(b.input) !== JSON.stringify(s.input)
    }

    if (b.record) {
      if (!src) throw new HttpError(409, 'Only a try that starts from a run can take the answers of the outside systems from the record.')
      if (changed) throw new HttpError(409, 'The record belongs to the input of that run. Undo your change to the input, or use the test systems.')
      if (['queued', 'running'].includes(src.status as string)) throw new HttpError(409, 'That run is still going. Try again when it has finished.')
      const r = await c.p.engine.replay({ tenantId: d.TT(), sourceRunId: src.id as string, bundleId: bundle.id, promptTexts: b.prompts, nodeConfig })
        .catch((e) => { throw new HttpError(400, (e as Error).message) })
      return ctx.json({ runId: r.runId, bundleId: bundle.id }, 202)
    }
    if (hasRedaction(input)) throw new HttpError(409, 'The input holds a value that was never kept, only a marker for it. Type a value where it says hidden.', { refusal: 'hidden-input' })
    const waiting = await d.prepare(name, !!made)
    const said = { ...(made?.documentsAndChat ? { documentsAndChat: made.documentsAndChat } : {}), ...(waiting.length ? { assistantsWaiting: waiting } : {}) }
    const real = await d.realSystemsUsed(bundle.ir, 'draft')
    if (real.length && !b.allowStaging) throw new HttpError(409, `A try does not call a real system unless you say so. This workflow's test connections are real: ${real.join(', ')}.`, { refusal: 'real-system', systems: real })
    const changes: Tried = { prompts: b.prompts, nodeConfig, ...(src ? {} : b.sample ? { sample: b.sample } : {}), ...(changed ? { input: true } : {}) }
    const turn = kept ? undefined : await d.chatTurnOf(name, bundle.ir, input)
    if (turn) { input = turn.input; customer = turn.customer ?? customer }
    else if (kept) input = { ...input, settings: kept.settings, assistant: kept.assistant }
    const r = await c.p.services.ingress.api(d.TT(), name, await d.stageInput(input), {
      label: 'draft', test: true, customer, ...(turn || kept ? { kind: 'chat' as const } : {}), requestId: `console-try-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      tried: { bundleId: bundle.id, parentRunId: src?.id as string | undefined, changes: { ...changes } },
    })
    return ctx.json({ runId: r.runId, bundleId: bundle.id, ...(turn ? { chat: { assistant: turn.assistant, settingsFrom: turn.settingsFrom } } : {}), ...said }, 202)
  })

  /** Keeps what was tried: each text becomes a version of its prompt, and a version of the workflow with them goes on draft. */
  api.post('/workflows/:name/playground/keep', async (ctx) => {
    const name = ctx.req.param('name')
    const b = z.object({ bundleId: z.string(), prompts: Texts.default({}), models: Models.default({}), note: z.string().trim().max(300).optional() }).parse(await ctx.req.json().catch(() => ({})))
    if (!Object.keys(b.prompts).length && !Object.keys(b.models).length) throw new HttpError(400, 'There is no change to keep. Change a prompt or a model first.')
    const base = (await versionOf(name, b.bundleId))!
    await own(b.prompts, base)
    const changed = await known(b.models, base)
    const by = ctx.get('actor')
    const saved: { key: string; version: number }[] = []
    const prompts: Record<string, string> = {}
    for (const [key, text] of Object.entries(b.prompts)) {
      // a text that is a version already, such as an older one that was picked, does not become a second one
      const same = (await c.p.services.prompts.versions(d.TT(), key)).find((v) => v.text === text)
      const v = same ?? await c.p.services.prompts.addVersion(d.TT(), key, text, { by, note: b.note || 'from the Playground' })
      if (same) await c.p.services.prompts.setLabel(d.TT(), key, 'draft', same.id, by)
      prompts[key] = v.id
      saved.push({ key, version: v.version })
    }
    const nodeConfig = Object.fromEntries(Object.entries(changed).map(([id, x]) => [id, { ...(base.tuning.nodeConfig[id] ?? {}), ...x }]))
    const next = await deployments.retune(d.TT(), base.id, { prompts, nodeConfig }, by)
    await deployments.setLabel(d.TT(), name, 'draft', next.id, { by })
    return ctx.json({ bundleId: next.id, prompts: saved, models: Object.keys(changed), fromFolder: d.fromFolder(name) }, 201)
  })
}
