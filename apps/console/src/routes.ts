import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Hono } from 'hono'
import { CHAT_APIS, chatBaseUrl, requestFields, type DocumentsChatSetup, type Env } from '@ap/control-api'
import { z, ZodError } from 'zod'
import { parse as parseYaml } from 'yaml'
import type { ProviderId } from '@ap/ai-providers'
import {
  EditedWorkflowError, handoffOf, handoffRevision, interviewFromFolder,
  EditError, caseForEdit, caseProblems, editCaseYaml, removeCaseYaml, editWorkflowYaml, canGenerate, checkClient, checkWorkflow, clientSlug, generateFolder, rebuildCheck, writeRebuildRecord, diffSpecs, frozenWrites, frozenDrift, markStale, readFrozen, lockedBoxes, setLock, planWrite, emptySpec, ProcessSpecSchema, irToGraph, listClientFiles, newInterview, packCode, readClientIr, specToIr,
  takeTurn, writeClientFiles, addRecordedCase, readRecordedCases, runComponentCases, type RecordedCall, specFromBlueprint, refOf, TOPICS, readBlueprintSamples, blueprintSampleFiles, writeFileText, readCases, sampleCases, hasUsableCases, upsertCaseYaml, promptKeysOf, type InterviewState, type OwnerInput, MAX_REPAIRS,
} from '@ap/builder'
import { describeOutcome } from './outcome.ts'
import { filesAheadOf } from './draft-behind.ts'
import { ownPrompts } from './own-prompts.ts'
import { currentVersion, fileText, planPrompt, type PromptPlan, type SyncVersion } from './prompt-sync.ts'
import { repeatScore } from './repeat.ts'
import { HARNESS_SETTINGS, isStandInModel, modelsInSpec, modelSpecSchema, parseClientTables, parseWorkflow, parseWorkflowYaml, PlatformError, stableStringify, TABLES_FILE, type ModelSpec } from '@ap/core'
import { safeFileName } from '@ap/services'
import { scopedDocuments, workingValue } from '@ap/ports'
import { readEvents } from '@ap/runtime'
import { loadEmails, prepareBlueprintAssistants, prepareWorkspaceForBlueprint, resolveFiles, seedAssistantPrompts, connectorLibraryText, kindOf, saveConnection, replaceConnectionSecret, removeConnectionSecret, needsOf, withFallbacks } from '@ap/control-api'
import { firstLoginPending, savedAnthropicKey, type ConsoleContext } from './context.ts'
import { HttpError } from './errors.ts'
import { NoProjectError } from './projects.ts'
import { projectRoutes } from './project-routes.ts'
import { focus, ModelChoice, phaseProvider, PlanningPhase, readTotals, reviewRequest, usageFile, type Choice, type Phase } from './phases.ts'
import { codeRoutes } from './code-routes.ts'
import { blueprintUnder } from './blueprint-assistants.ts'
import type { ChatTry } from './playground-routes.ts'
import { platformStep, STEP_NAME } from './step-source.ts'
import { databaseRoutes } from './database-routes.ts'
import { assistantsOfFolderFor, assistantsOfFolderNotMade, documentsChatRoutes, searchedWithoutConfirmation, setUpDocumentsChat, takenAway, workspaceFacts } from './documents-chat.ts'
import { licenceRoutes } from './licence-routes.ts'
import { clientReport } from './report.ts'
import { playgroundRoutes } from './playground-routes.ts'
import { chooseRunWith, chosenModel, runWithView } from './run-with.ts'
import { freeAiView, useFreeAi } from './free-ai.ts'


const NL = String.fromCharCode(10)
const Provider = z.enum(['anthropic', 'claude-cli', 'codex-cli', 'scripted', ...CHAT_APIS])
const Answers = z.array(z.object({ questionId: z.string(), text: z.string().optional(), skipped: z.boolean().optional() }))

/** The routes the console adds on top of the control API: AI choice, interviews, client folders, builds, deploy and run. */
export function builderRoutes(c: ConsoleContext) {
  const api = new Hono<Env>()
  const busy = new Set<string>()
  /** Who is asking, per request: the workspace (from x-tenant-id) decides the folders, the builds and every platform call. */
  const als = new AsyncLocalStorage<{ T: string }>()
  const scope = () => {
    const st = als.getStore()!
    return { T: st.T, /** The build manager of this workspace in the open project. Throws when no project is open. */ get builds() { return c.buildsFor(st.T) } }
  }
  const TT = () => scope().T
  const cdir = () => {
    const d = join(c.clientsDir, scope().T)
    mkdirSync(d, { recursive: true })
    return d
  }
  api.use('*', async (ctx, next) => {
    const T = ctx.get('tenant')
    await c.projects.during(() => als.run({ T }, () => next()))
  })

  api.onError((e, ctx) => {
    if (e instanceof NoProjectError) return ctx.json({ error: e.message, noProject: true }, 409)
    if (e instanceof HttpError) return ctx.json({ error: e.message, ...e.extra }, e.status as any)
    if (e instanceof PlatformError) return ctx.json({ error: e.message }, e.kind === 'not_found' ? 404 : e.kind === 'conflict' ? 409 : 400)
    if (e instanceof ZodError) return ctx.json({ error: 'The request was not understood: ' + e.issues.map((i) => `${i.path.join('.') || 'body'} ${i.message}`).join('; ') }, 400)
    c.p.log.error('request failed', requestFields(ctx, e, 500))
    return ctx.json({ error: (e as Error).message }, 500)
  })

  const body = async <S extends z.ZodTypeAny>(ctx: { req: { json: () => Promise<unknown> } }, s: S): Promise<z.infer<S>> => s.parse(await ctx.req.json().catch(() => ({})))
  const interview = (id: string) => {
    const s = c.interviews.get(id)
    // a workspace sees only its own interviews
    if (!s || (s.tenant ?? c.tenant) !== TT()) throw new HttpError(404, 'That interview was not found.')
    return s
  }
  /** The components a client folder may use, and loading the ones built in it. */
  const componentsOf = (name: string) => c.projects.componentsOf(TT(), clientSlug(name))
  const loadOwn = (name: string) => c.projects.loadWorkspace(TT(), clientSlug(name))
  const clientDir = (name: string) => join(cdir(), clientSlug(name))
  const needClient = (name: string) => {
    // a name without letters or digits would stand for the folder that holds them all
    if (!clientSlug(name) || !existsSync(clientDir(name))) throw new HttpError(404, `There is no client folder called ${name}.`)
  }
  /** A blueprint's files as Generate copies them into a folder. */
  const blueprintSource = (name: string) => {
    const bp = c.blueprints.get(name)
    return bp ? { name: bp.meta.name, title: bp.meta.title, samples: readBlueprintSamples(bp.dir), prompts: bp.prompts } : undefined
  }

  // ---- AI providers ("Ask with") ----
  const aiView = async (fresh = false) => {
    const readiness = await c.providers.readiness(fresh)
    return { providers: readiness, pick: await c.providers.defaultPick(), last: c.providers.last() ?? null, settings: c.settings.publicView(c.env, await savedAnthropicKey(c.aiVault)) }
  }
  api.get('/ai', async (ctx) => ctx.json(await aiView()))
  const phaseFile = (client: string) => usageFile(c.projectData, TT(), clientSlug(client))
  const forPhase = (id: ProviderId, phase: Phase, choice: Choice, client: string) =>
    phaseProvider(c.providers.get(id), phase, choice, phaseFile(client))
  api.get('/ai/phase-usage/:client', ctx => ctx.json(readTotals(phaseFile(ctx.req.param('client')))))
  api.put('/ai/settings', async (ctx) => {
    const { chatApi, anthropicApiKey, ...settings } = await body(ctx, z.object({
      anthropicApiKey: z.string().nullable().optional(), anthropicModel: z.string().optional(),
      claudeModel: z.string().optional(), codexModel: z.string().optional(), claudeUseEnvKey: z.boolean().optional(), localAtOnce: z.number().int().min(1).max(8).optional(),
      chatApi: z.object({
        id: z.enum(CHAT_APIS), model: z.string().trim().max(256).optional(),
        apiKey: z.string().trim().min(1).max(8192).regex(/^[!-~]+$/).nullable().optional(),
        baseUrl: z.string().trim().max(2048).optional(),
      }).optional(),
    }))
    if (chatApi) {
      const { id, model, apiKey, baseUrl } = chatApi
      if (baseUrl !== undefined && (id !== 'compatible' || !apiKey)) throw new HttpError(400, 'Enter a new compatible API key when changing the endpoint.')
      if (apiKey === null) {
        await c.aiVault.delete(id)
      } else if (apiKey) {
        if (c.env[id.toUpperCase() + '_API_KEY']?.trim()) throw new HttpError(400, 'An environment key is already active. Remove it before saving another key.')
        const url = id === 'compatible' && baseUrl ? chatBaseUrl(baseUrl) : undefined
        if (id === 'compatible' && (!url || !model)) throw new HttpError(400, 'Enter a model ID and an HTTPS base URL without credentials or query parameters. Localhost also accepts HTTP.')
        await c.aiVault.set(id, JSON.stringify({ apiKey, baseUrl: url }))
      }
      if (model !== undefined) c.settings.update({ [`${id}Model`]: model })
    }
    if (anthropicApiKey !== undefined) {
      if (anthropicApiKey?.trim()) await c.aiVault.set('anthropic', JSON.stringify({ apiKey: anthropicApiKey.trim() }))
      else await c.aiVault.delete('anthropic')
      c.settings.update({ anthropicApiKey: undefined })
    }
    if (Object.keys(settings).length) c.settings.update(settings)
    return ctx.json(await aiView(true))
  })
  /** "Run workflows with": who answers for the steps that name no real model. */
  api.get('/ai/run-with', async (ctx) => ctx.json(await runWithView(c, TT(), { fresh: ctx.req.query('fresh') === '1', offer: ctx.req.query('offer') === '1' })))
  api.put('/ai/run-with', async (ctx) => {
    const b = await body(ctx, z.object({ model: z.string().min(1).max(256).nullable(), live: z.boolean().optional() }))
    return ctx.json(await chooseRunWith(c, TT(), b, ctx.get('actor')))
  })
  /** AI without a paid account: a model on this computer, or Google's free key. */
  api.get('/ai/free', async (ctx) => ctx.json(await freeAiView(c, c.modelFetch)))
  api.put('/ai/free', async (ctx) => {
    const b = await body(ctx, z.object({
      kind: z.enum(['ollama', 'gemini']), model: z.string().trim().min(1).max(256),
      apiKey: z.string().trim().min(1).max(8192).regex(/^[!-~]+$/).optional(), replace: z.boolean().optional(),
    }))
    return ctx.json(await useFreeAi(c, TT(), b, c.modelFetch))
  })
  api.put('/ai/last', async (ctx) => {
    const b = await body(ctx, z.object({ provider: Provider }))
    c.providers.remember(b.provider)
    return ctx.json({ ok: true })
  })
  api.post('/ai/test', async (ctx) => {
    const b = await body(ctx, z.object({ provider: Provider }))
    return ctx.json(await c.providers.test(b.provider))
  })

  // ---- Interviews ----
  /** Boxes of the interview whose code is built in its client folder (a component.ts under the box's component). */
  const builtOf = (s: InterviewState) => {
    const dir = join(cdir(), clientSlug(s.client), 'components')
    if (!existsSync(dir)) return []
    try {
      return specToIr(s.spec, c.baseCatalog()).boxes.filter((b) => b.needsCode && existsSync(join(dir, ...b.use.split('/'), 'component.ts'))).map((b) => b.id)
    } catch {
      return []
    }
  }
  /** Box id and label of each box that uses one of these components. */
  const boxesUsing = (s: InterviewState, uses: string[]) => {
    try {
      const want = new Set(uses)
      return specToIr(s.spec, c.baseCatalog()).boxes.filter((b) => want.has(b.use)).map((b) => ({ id: b.id, label: s.spec.steps.find((x) => x.id === b.id)?.label ?? b.id, use: b.use }))
    } catch {
      return []
    }
  }
  /** Built boxes whose contract Generate changed with the owner's leave: their code must be built again. */
  const staleOf = (s: InterviewState) => boxesUsing(s, Object.keys(readFrozen(clientDir(s.client)).stale)).map((b) => b.id)
  const viewOf = (s: InterviewState) => {
    let graph = null as ReturnType<typeof irToGraph> | null
    let graphError: string | undefined
    try {
      const { ir } = specToIr(s.spec, c.catalog(TT()))
      graph = irToGraph(parseWorkflow(ir), componentsOf(s.client))
    } catch (e) {
      graphError = (e as Error).message
    }
    const built = builtOf(s)
    return { interview: s, graph, graphError, topics: TOPICS, can: canGenerate(s), built, locked: lockedBoxes(s, built), stale: staleOf(s) }
  }
  const models = async () => {
    // a new workspace has no models yet: give it the two stand-ins, which cost nothing and call nothing
    if (!(await c.p.services.admin.models(TT())).length) {
      await c.p.services.admin.upsertModel(TT(), { name: 'fake-fast', provider: 'fake', inputPerMTok: 0.25, outputPerMTok: 1.25 })
      await c.p.services.admin.upsertModel(TT(), { name: 'fake-reader', provider: 'fake', inputPerMTok: 3, outputPerMTok: 15, fallback: 'fake-fast' })
    }
    return (await c.p.services.admin.models(TT())).map((m: any) => m.name as string)
  }
  /** What a person can pick for one step: Claude Code and Codex where this computer has them, then the models of the workspace. */
  const stepModels = async () => [...(c.local?.names ?? []), ...(await models())]

  api.get('/interviews', (ctx) => ctx.json(c.interviews.list().filter((s) => (s.tenant ?? c.tenant) === TT()).map((s) => ({ id: s.id, client: s.client, title: s.title, phase: s.phase, updatedAt: s.updatedAt, steps: s.spec.steps.length, known: Object.values(s.topics).filter((t) => t.status === 'known').length, topics: Object.keys(s.topics).length, blueprint: s.blueprint?.title ?? null, blueprintName: s.blueprint?.name ?? null }))))

  /**
   * The name a new workflow runs under. Two workflows from one blueprint would else share it, and with it their draft,
   * their runs and what is live: the second one takes the name the person gave it. A workflow keeps the name it has.
   */
  const freeName = (name: string, own: string) => {
    const names = new Map((existsSync(cdir()) ? readdirSync(cdir()) : []).flatMap((n) => {
      try {
        return existsSync(join(cdir(), n, 'workflow.yaml')) ? [[n, readClientIr(cdir(), n).workflow] as const] : []
      } catch {
        return []
      }
    }))
    if (names.has(own)) return names.get(own)!
    const taken = new Set(names.values())
    if (!taken.has(name)) return name
    let free = own
    for (let i = 2; taken.has(free); i++) free = `${own}-${i}`
    return free
  }

  /** The folder a conversation writes: its own name, unless another conversation has written there. */
  const freeFolder = (s: InterviewState) => {
    const others = c.interviews.list().filter((x) => x.id !== s.id && (x.tenant ?? c.tenant) === TT())
    if (!others.some((x) => x.generatedAt && clientSlug(x.client) === clientSlug(s.client)) || !existsSync(clientDir(s.client))) return s.client
    const taken = new Set([...others.map((x) => clientSlug(x.client)), ...readdirSync(cdir())])
    let n = 2
    while (taken.has(`${clientSlug(s.client)}-${n}`)) n++
    return `${clientSlug(s.client)}-${n}`
  }

  /** Which prompts this workflow uses, and which ones the others do: from their files, and from what is deployed. */
  const promptUse = async (folder: string) => {
    const mine = new Set<string>()
    const taken = new Set<string>()
    const own = new Set<string>()
    for (const n of existsSync(cdir()) ? readdirSync(cdir()) : []) {
      if (!existsSync(join(cdir(), n, 'workflow.yaml'))) continue
      try {
        const ir = readClientIr(cdir(), n)
        if (n === folder) own.add(ir.workflow)
        const registry = componentsOf(n)
        for (const node of Object.values(ir.nodes)) for (const key of promptKeysOf(node, registry)) (n === folder ? mine : taken).add(key)
      } catch {
        /* a folder that does not read uses no prompt */
      }
    }
    for (const r of await c.p.root.forTenant(TT()).query('select distinct workflow, bundle_id from bundle_labels')) {
      if (own.has(r.workflow as string)) continue
      const b = await c.p.services.deployments.get(TT(), r.bundle_id as string)
      if (!b) continue
      const registry = await c.p.componentsOf(TT(), b)
      for (const node of Object.values(b.ir.nodes)) for (const key of promptKeysOf(node, registry)) taken.add(key)
    }
    return { mine, taken }
  }

  api.post('/interviews', async (ctx) => {
    const b = await body(ctx, ModelChoice.extend({ id: z.string().regex(/^iv-[a-z0-9]{6,16}$/).optional(), client: z.string().min(1), title: z.string().optional(), provider: Provider, text: z.string().min(1), blueprint: z.string().optional() }))
    const slug = clientSlug(b.client)
    if (!slug) throw new HttpError(400, 'Give the client a name with letters or digits.')
    const id = b.id ?? `iv-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
    if (c.interviews.get(id)) throw new HttpError(409, 'That interview already exists.')
    // start from the closest blueprint unless the owner chose one or none
    const wanted = b.blueprint ?? 'auto'
    const hit = wanted === 'none' ? undefined : wanted === 'auto' ? c.blueprints.closest(b.text)?.blueprint : c.blueprints.get(wanted)
    let spec
    try {
      spec = hit ? specFromBlueprint(hit, c.catalog(TT())) : undefined
    } catch {
      spec = undefined
    }
    if (spec?.name) spec = { ...spec, name: freeName(spec.name, slug) }
    const s = newInterview({ id, client: slug, title: b.title ?? b.client, provider: b.provider, tenant: TT(), ...(hit && spec ? { blueprint: refOf(hit), spec } : {}) })
    c.providers.remember(b.provider)
    // saved only once the first turn succeeds: a failed start would otherwise leave an empty interview behind on every try
    return runTurn(ctx, s, { text: b.text }, b.provider, 'understand', b, { fresh: true })
  })

  /** What the provider is doing right now, per interview, so the screen can show it is working. Kept in memory only. */
  const progress = new Map<string, { tenant: string; provider: string; startedAt: number; events: { at: number; text: string }[]; done: boolean }>()
  api.get('/interviews/:id/progress', (ctx) => {
    const p = progress.get(ctx.req.param('id'))
    if (!p || p.tenant !== TT()) return ctx.json({ busy: false, events: [], elapsedMs: 0 })
    return ctx.json({ busy: !p.done, provider: p.provider, startedAt: p.startedAt, elapsedMs: Date.now() - p.startedAt, events: p.events })
  })

  /** A turn answers from the state it started with, so a change made while it runs would be undone when it ends. */
  const notThinking = (id: string) => {
    if (busy.has(id)) throw new HttpError(409, 'The builder is still thinking about the last message. Try again when it has answered.')
  }

  const runTurn = async (ctx: { json: (o: unknown, s?: any) => Response }, s: InterviewState, input: OwnerInput, provider: ProviderId, phase: keyof typeof focus, choice: Choice, { fresh = false, note: instruction }: { fresh?: boolean; note?: string } = {}) => {
    if (busy.has(s.id)) throw new HttpError(409, 'The builder is still thinking about the last message.')
    busy.add(s.id)
    const prog = { tenant: TT(), provider, startedAt: Date.now(), events: [] as { at: number; text: string }[], done: false }
    progress.set(s.id, prog)
    const note = (text: string) => {
      const last = prog.events.at(-1)
      // "Writing the reply, 300 characters" updates one line instead of adding hundreds
      if (last && last.text.startsWith('Writing the reply') && text.startsWith('Writing the reply')) prog.events[prog.events.length - 1] = { at: Date.now() - prog.startedAt, text }
      else prog.events.push({ at: Date.now() - prog.startedAt, text })
      if (prog.events.length > 40) prog.events.splice(0, prog.events.length - 40)
    }
    try {
      const next = await takeTurn(s, input, { provider: forPhase(provider, phase, choice, s.client), catalog: c.catalog(TT()), models: await models(), facts: await workspaceFacts(c.p, TT(), { name: clientSlug(s.client), known: blueprintCollections(s.client, s.blueprint?.name) }), connectors: connectorLibraryText(), sessionDir: join(c.projectData, 'scratch', s.id, provider), onProgress: note, built: builtOf(s) }, instruction)
      c.interviews.save(next)
      c.providers.remember(provider)
      return ctx.json(viewOf(next))
    } catch (e) {
      const kept = fresh ? undefined : ((e as any).state as InterviewState | undefined)
      if (kept) c.interviews.save(kept)
      throw new HttpError(502, (e as Error).message, kept ? viewOf(kept) : {})
    } finally {
      prog.done = true
      busy.delete(s.id)
    }
  }

  api.get('/interviews/:id', (ctx) => ctx.json(viewOf(interview(ctx.req.param('id')))))

  api.post('/clients/:name/continue', async (ctx) => {
    const b = await body(ctx, z.object({ projectKey: z.string().optional() }))
    if (b.projectKey && b.projectKey !== c.projects.current?.key) throw new HttpError(409, 'The open project changed. Reopen this workflow.')
    const client = ctx.req.param('name')
    if (!client || client !== clientSlug(client)) throw new HttpError(400, 'Choose a workflow folder.')
    needClient(client)
    let state: InterviewState
    try {
      state = interviewFromFolder(cdir(), {
        client, tenant: TT(), id: `iv-${randomUUID().replaceAll('-', '').slice(0, 16)}`,
        blueprint: name => {
          const bp = c.blueprints.get(name)
          return bp && refOf(bp)
        },
      })
    } catch (e) {
      if (e instanceof EditedWorkflowError) throw new HttpError(409, e.message)
      throw new HttpError(409, 'Cannot continue from these files. Check the specification, workflow, rebuild record and installed blueprint against the last generated version.')
    }
    c.interviews.save(state)
    return ctx.json({ id: state.id }, 201)
  })

  api.post('/interviews/:id/turn', async (ctx) => {
    const b = await body(ctx, ModelChoice.extend({ provider: Provider, phase: PlanningPhase.optional(), text: z.string().optional(), answers: Answers.optional() }))
    // a phase adds its instruction only when the person chose it; a normal reply counts as planning but reads the same prompt as before
    return runTurn(ctx, interview(ctx.req.param('id')), { text: b.text, answers: b.answers }, b.provider, b.phase ?? 'plan', b, { note: b.phase && focus[b.phase] })
  })

  /** Sends the compiler's complaints back to the builder as the next turn. */
  api.post('/interviews/:id/fix', async (ctx) => {
    const b = await body(ctx, ModelChoice.extend({ provider: Provider }))
    const s = interview(ctx.req.param('id'))
    const check = checkClient(cdir(), s.client, componentsOf(s.client))
    if (check.ok) throw new HttpError(409, 'The workflow has no compile errors, so there is nothing to fix.')
    const lines = check.errors.map((e) => `- ${e.text}${e.hint ? ` (${e.hint})` : ''}`).join('\n')
    return runTurn(ctx, s, { text: `The compiler found these problems in the workflow you described. Please fix them in spec_patch. Change only what these problems name, and do not turn a library box into one that needs code: if a box you added cannot work with the library, take it out and lead its arrow to the box that does the nearest thing.\n${lines}` }, b.provider, 'analyze', b)
  })

  /** What Generate would make from the interview as it is now. */
  const generationOf = (s: InterviewState) => {
    const can = canGenerate(s)
    const open = [
      ...(s.spec.facts.notes ?? []),
      ...s.questions.filter((q) => q.status === 'skipped').map((q) => `Skipped by the owner: ${q.text}`),
      ...can.gaps.map((g) => `Not discussed yet: ${g}`),
      ...can.partial.map((g) => `Only partly discussed: ${g}`),
    ]
    const spec = { ...s.spec, name: s.spec.name ?? clientSlug(s.client) }
    // a blueprint brings its first prompts, its test cases and the fixtures they use, so the boxes it kept can run a sample at once
    return { can, spec, g: generateFolder(spec, c.baseCatalog(), { notes: open }, s.blueprint ? blueprintSource(s.blueprint.name) : undefined) }
  }
  /** The spec the last Generate wrote into the client folder, or none. */
  const lastGenerated = (s: InterviewState) => {
    const f = join(clientDir(s.client), 'spec.json')
    try {
      return existsSync(f) ? ProcessSpecSchema.parse(JSON.parse(readFileSync(f, 'utf8'))) : undefined
    } catch {
      return undefined
    }
  }
  /** Built boxes (accepted code) whose contract or test cases these planned writes would change. Accepted code is frozen. */
  const frozenHits = (s: InterviewState, plan: ReturnType<typeof planWrite>) => {
    const hits = frozenWrites(clientDir(s.client), plan)
    return boxesUsing(s, hits.map((h) => h.use)).map((b) => ({ id: b.id, label: b.label, use: b.use, files: hits.find((h) => h.use === b.use)!.files }))
  }
  /** What changed since the last Generate, which files Generate would write, and built boxes whose contract changed. */
  const changesOf = (s: InterviewState) => {
    const { g, spec } = generationOf(s)
    const before = lastGenerated(s)
    const changes = diffSpecs(before ?? emptySpec(), ProcessSpecSchema.parse(spec))
    const plan = planWrite(clientDir(s.client), g.files)
    const files = [...plan.filter((f) => f.status !== 'same'), ...takenAway(clientDir(s.client), g.files)]
    return { generatedBefore: !!before, changes, files, rebuild: frozenHits(s, plan), stale: staleOf(s) }
  }

  api.get('/interviews/:id/changes', (ctx) => ctx.json(changesOf(interview(ctx.req.param('id')))))

  api.put('/interviews/:id/lock', async (ctx) => {
    const b = await body(ctx, z.object({ box: z.string(), locked: z.boolean() }))
    const s = interview(ctx.req.param('id'))
    notThinking(s.id)
    let next: InterviewState
    try {
      next = setLock(s, b.box, b.locked)
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
    c.interviews.save(next)
    return ctx.json(viewOf(next))
  })

  api.post('/interviews/:id/generate', async (ctx) => {
    // `rebuild`: built boxes whose contract the owner agrees to change; their code is then marked to be built again
    const b = await body(ctx, z.object({ rebuild: z.array(z.string()).optional() }))
    const s = interview(ctx.req.param('id'))
    notThinking(s.id)
    if (s.handoffRevision) {
      let revision: string | undefined
      try { revision = handoffRevision(clientDir(s.client)) } catch { /* missing or replaced files */ }
      if (revision !== s.handoffRevision) throw new HttpError(409, 'The shared workflow changed. Review the latest files and continue from them before generating again.')
    }
    // another conversation that began with the same name may have written its folder first: its files are not replaced
    if (!s.generatedAt && !s.handoffRevision) s.client = freeFolder(s)
    // another workflow may have taken the name since this conversation began
    if (!s.generatedAt && s.spec.name) s.spec = { ...s.spec, name: freeName(s.spec.name, clientSlug(s.client)) }
    // so do its prompts: changing one here must not change another workflow
    s.spec = ownPrompts(s.spec, clientSlug(s.client), { ...(await promptUse(clientSlug(s.client))), catalog: c.baseCatalog(), texts: s.blueprint && blueprintSource(s.blueprint.name)?.prompts })
    const { can, spec, g } = generationOf(s)
    if (!can.ok) throw new HttpError(400, can.blockers.join(' '))
    const changes = diffSpecs(lastGenerated(s) ?? emptySpec(), ProcessSpecSchema.parse(spec))
    // accepted code is frozen: Generate does not rewrite its contract or cases unless the owner names those boxes
    const hits = frozenHits(s, planWrite(clientDir(s.client), g.files))
    const agreed = new Set(b.rebuild ?? [])
    const refused = hits.filter((h) => !agreed.has(h.id))
    if (refused.length)
      throw new HttpError(
        409,
        `Generate would change the contract of built code: ${refused.map((h) => h.label).join(', ')}. That code was accepted for the old contract. Generate again and agree to build ${refused.length > 1 ? 'them' : 'it'} again, or undo the change.`,
        { frozen: refused },
      )
    const report = writeClientFiles(cdir(), s.client, g.files)
    writeRebuildRecord(clientDir(s.client), { ...g.record, handoff: handoffOf(s) })
    markStale(clientDir(s.client), [...new Set(hits.map((h) => h.use))])
    await loadOwn(s.client)
    c.interviews.save({ ...s, phase: 'generated', generatedAt: new Date().toISOString(), spec,
      ...(s.handoffRevision ? { handoffRevision: handoffRevision(clientDir(s.client)) } : {}) })
    return ctx.json({ report: { dir: `clients/${TT()}/${clientSlug(s.client)}`, written: report.written, kept: report.kept, ...(report.removed ? { removed: report.removed } : {}) }, changes, rebuild: hits.map((h) => ({ id: h.id, label: h.label })), check: checkClient(cdir(), s.client, componentsOf(s.client)), boxes: g.boxes })
  })

  api.delete('/interviews/:id', (ctx) => {
    notThinking(interview(ctx.req.param('id')).id)
    rmSync(join(c.projectData, 'interviews', ctx.req.param('id') + '.json'), { force: true })
    rmSync(join(c.projectData, 'scratch', ctx.req.param('id')), { recursive: true, force: true })
    progress.delete(ctx.req.param('id'))
    return ctx.json({ ok: true })
  })

  // ---- Client folders ----
  const casesOf = (name: string) => {
    const f = join(clientDir(name), 'tests', 'cases.yaml')
    return existsSync(f) ? (((parseYaml(readFileSync(f, 'utf8')) as any)?.cases ?? []) as unknown[]) : []
  }
  const blueprintOf = (name: string): string | undefined => {
    const f = join(clientDir(name), 'blueprint.json')
    try {
      return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')).name as string) : undefined
    } catch {
      return undefined
    }
  }
  /** The collections a folder's blueprint brings. They are in the workspace before the folder is set up, and they are its own. */
  const blueprintCollections = (name: string, started?: string): string[] => {
    const bp = blueprintOf(name) ?? started
    return (bp ? c.blueprints.get(bp)?.knowledge.map((k) => k.name) : undefined) ?? []
  }
  const connectionsOf = async (name: string) => {
    const f = join(clientDir(name), 'connections.yaml')
    const wanted = existsSync(f) ? (((parseYaml(readFileSync(f, 'utf8')) as any)?.connections ?? []) as { name: string; kind: string; purpose?: string; readOnly?: boolean }[]) : []
    const have = new Set((await c.p.services.connections.list(TT())).map((x: any) => x.name))
    return wanted.map((w) => ({ ...w, connected: have.has(w.name) }))
  }

  api.get('/clients', (ctx) =>
    ctx.json(
      existsSync(cdir())
        ? readdirSync(cdir())
            .filter((n) => statSync(join(cdir(), n)).isDirectory() && existsSync(join(cdir(), n, 'workflow.yaml')))
            .map((n) => {
              let ir
              try {
                ir = readClientIr(cdir(), n)
              } catch {
                // one folder with a mistake in workflow.yaml must not hide the others
                return { name: n, workflow: null, boxes: 0, ok: false, needsCode: 0, errors: 1, built: 0 }
              }
              const ck = checkWorkflow(ir, componentsOf(n))
              return { name: n, workflow: ir.workflow, boxes: Object.keys(ir.nodes).length, ok: ck.ok, needsCode: ck.needsCode.length, errors: ck.errors.length, built: scope().builds.list(clientSlug(n)).filter((b: { status: string }) => b.status === 'accepted').length }
            })
        : [],
    ),
  )

  // An empty request previews the impact. Recheck all dependencies on confirmation.
  api.post('/clients/:name/remove', async (ctx) => {
    const name = ctx.req.param('name')
    const request = await body(ctx, z.object({ deployedOnly: z.boolean().default(false), confirm: z.string().optional(), revision: z.string().optional() }))
    const dir = request.deployedOnly ? undefined : clientDir(name)
    if (dir) {
      if (name !== clientSlug(name)) throw new HttpError(400, 'Invalid workflow folder.')
      needClient(name)
      if (lstatSync(dir).isSymbolicLink()) throw new HttpError(409, 'Cannot remove a linked folder.')
    }
    const workflow = dir ? readClientIr(cdir(), name).workflow : name
    const revision = () => dir
      ? createHash('sha256').update(dir).update(readFileSync(join(dir, 'workflow.yaml'))).digest('hex')
      : JSON.stringify([TT(), workflow, 'deployed'])
    const before = revision()
    let backup: string | undefined
    try {
      const result = await c.p.root.forTenant(TT()).transaction(async (tx) => {
        const labels = await tx.query('select label, bundle_id from bundle_labels where workflow = $1 order by label for update', [workflow])
        if (!dir && !labels.length) throw new HttpError(404, 'This workflow is no longer deployed.')
        const revisionId = createHash('sha256').update(before).update(JSON.stringify(labels)).digest('hex')
        const blockers: string[] = []
        for (const s of await tx.query('select name, paused from schedules where workflow = $1', [workflow])) {
          blockers.push(`Remove the ${s.paused ? 'paused' : 'active'} schedule "${s.name}" under Schedules first.`)
        }
        for (const a of await tx.query('select name from assistants where workflow = $1', [workflow])) blockers.push(`Disconnect assistant "${a.name}" first.`)
        if ((await tx.query("select 1 from runs where workflow = $1 and status not in ('finished','failed','cancelled') limit 1", [workflow])).length) blockers.push('Finish or cancel pending runs first.')
        if (dir && scope().builds.list(name).some((b) => b.status === 'running')) blockers.push('Wait for the build to finish.')
        for (const row of await tx.query('select id, workflows from client_customers')) {
          const routes = (row.workflows ?? {}) as Record<string, string>
          if (Object.hasOwn(routes, workflow) || Object.values(routes).includes(workflow)) blockers.push(`Remove the workflow routing for customer ${row.id} first.`)
        }
        const callers = await tx.query(`select distinct l.workflow from bundle_labels l join bundles b on b.id = l.bundle_id
          where l.workflow <> $1 and exists (select 1 from jsonb_each(b.ir->'nodes') n
            where n.value->>'use' = 'flow/run-workflow' and n.value->'config'->>'workflow' = $1)`, [workflow])
        for (const row of callers) blockers.push(`Workflow "${row.workflow}" calls this workflow.`)
        for (const other of readdirSync(cdir())) {
          if ((dir && other === name) || !existsSync(join(cdir(), other, 'workflow.yaml'))) continue
          if (other !== clientSlug(other)) continue
          try {
            const ir = readClientIr(cdir(), other)
            if (ir.workflow === workflow) blockers.push(`Folder "${other}" also uses this workflow name.`)
            if (Object.values(ir.nodes).some((n) => n.use === 'flow/run-workflow' && n.config?.workflow === workflow)) {
              blockers.push(`Folder "${other}" calls this workflow.`)
            }
          } catch {
            // A broken local draft cannot run. Deployed references are checked separately above.
          }
        }
        if (request.confirm === undefined) return { workflow, revision: revisionId, labels: labels.map((l) => l.label), blockers }
        if (request.confirm !== name || request.revision !== revisionId || revision() !== before) throw new HttpError(409, 'Workflow changed or confirmation did not match. Reopen the dialog.')
        if (blockers.length) throw new HttpError(409, blockers.join(' '))
        await tx.query('delete from bundle_labels where workflow = $1', [workflow])
        if (!dir) return { removed: true }
        const archive = join(cdir(), '.removed')
        mkdirSync(archive, { recursive: true })
        if (lstatSync(archive).isSymbolicLink()) throw new HttpError(409, 'Cannot use a linked archive.')
        const target = join(archive, name + '-' + randomUUID())
        renameSync(dir, target)
        backup = target
        return { removed: true }
      })
      return ctx.json(result)
    } catch (error) {
      if (dir && backup && !existsSync(dir)) renameSync(backup, dir)
      throw error
    }
  })

  api.get('/clients/:name', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const check = checkClient(cdir(), name, componentsOf(name))
    let graph = null
    let ir = null
    try {
      ir = readClientIr(cdir(), name)
      graph = irToGraph(ir, componentsOf(name))
    } catch {
      /* no workflow yet */
    }
    return ctx.json({ name: clientSlug(name), workflow: ir?.workflow ?? null, description: ir?.description ?? '', ir, graph, check, files: listClientFiles(clientDir(name)), cases: casesOf(name), connections: await connectionsOf(name), builds: scope().builds.list(clientSlug(name)) })
  })

  api.route('/', codeRoutes(c, {
    tenant: TT, workspaceDir: cdir, clientDir, needClient, componentsOf, loadOwn,
    folderOf: (workflow) => { const s = sourceOf(workflow); return s.kind === 'folder' ? s.name : undefined },
  }))
  api.route('/', documentsChatRoutes(c, { tenant: TT, clientDir, needClient, known: blueprintCollections }))

  /** Makes the folder's files again from spec.json and the inputs of the last Generate, and says whether they come out the same. */
  /**
   * The workflow as one file to import on a server: the YAML, the prompt texts (the workspace's, else the folder's)
   * and the model entries it names. No connection, secret or key is part of it.
   */
  api.get('/clients/:name/export', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const dir = clientDir(name)
    if (existsSync(tablesFile(name))) throw new HttpError(409, 'This workflow uses its own data tables, which the server cannot create yet.')
    await loadOwn(name)
    const check = checkClient(cdir(), name, componentsOf(name))
    if (!check.ok || check.needsCode.length) throw new HttpError(409, 'The workflow does not compile yet, or has steps that need code, so it cannot be downloaded for the server.', { check })
    const yaml = readFileSync(join(dir, 'workflow.yaml'), 'utf8')
    const ir = parseWorkflowYaml(yaml)
    const need = needsOf(componentsOf(name), ir)
    const pdir = join(dir, 'prompts')
    const inFolder = existsSync(pdir) ? readdirSync(pdir).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3)) : []
    const prompts: Record<string, string> = {}
    for (const key of new Set([...inFolder, ...need.prompts])) {
      const versions = await c.p.services.prompts.versions(TT(), key)
      const current = versions.find((v) => v.labels.includes('draft')) ?? versions[0]
      const file = join(pdir, `${key}.md`)
      const text = current?.text ?? (existsSync(file) ? fileText(readFileSync(file, 'utf8')) : undefined)
      if (text !== undefined) prompts[key] = text
    }
    const models = withFallbacks(await c.p.services.admin.models(TT()), need.models).map(({ enabled, ...m }) => m)
    // the server has no such choice: the screen says what the steps without a model of their own do there
    const runWith = need.models.some(isStandInModel) ? chosenModel(c.settings, TT(), !!c.local) : undefined
    return ctx.json({ format: 1, workflow: ir.workflow, yaml, prompts, models, ...(runWith ? { runWith } : {}) })
  })

  api.get('/clients/:name/rebuild-check', (ctx) => {
    needClient(ctx.req.param('name'))
    const dir = clientDir(ctx.req.param('name'))
    // accepted code that changed outside the console (not by Generate, not by the Code tab's Save) is reported too
    return ctx.json({ ...rebuildCheck(dir, c.baseCatalog(), blueprintSource), frozenDrift: frozenDrift(dir) })
  })

  api.post('/clients/:name/check', (ctx) => {
    needClient(ctx.req.param('name'))
    return ctx.json(checkClient(cdir(), ctx.req.param('name'), componentsOf(ctx.req.param('name'))))
  })

  // ---- The client's own data tables: declared in tables.yaml, applied by the owner ----
  const tablesFile = (name: string) => join(clientDir(name), TABLES_FILE)
  /**
   * The folder as the change log knows it, so another folder or project cannot take over a table by using its name.
   * It must not depend on where the project sits on disk, or moving it would lock the owner out of their own tables.
   */
  const folderRef = (name: string) => {
    const project = c.projects.identity()
    return `${project ? `projects/${project}/` : ''}clients/${TT()}/${clientSlug(name)}`
  }
  const declaredIn = (text: string | null) => {
    try {
      return parseClientTables(text ?? '')
    } catch (e) {
      throw new HttpError(400, `${TABLES_FILE}: ${(e as Error).message}`)
    }
  }
  const tablesText = (name: string) => (existsSync(tablesFile(name)) ? readFileSync(tablesFile(name), 'utf8') : null)
  const tablesView = async (name: string) => {
    const content = tablesText(name)
    const folder = folderRef(name)
    const service = c.p.services.clientTables
    const mine = (await service.applied(TT())).filter((t) => t.folder === folder)
    const rest = { tables: mine.map((t) => t.definition), history: await service.history(TT(), folder) }
    try {
      const { changes, statements, refused, hash } = await service.plan(TT(), folder, declaredIn(content))
      return { content, plan: { changes, statements, refused, hash }, ...rest }
    } catch (e) {
      // a file edited by hand that does not read is still shown, with what is wrong with it
      if (!(e instanceof HttpError)) throw e
      return { content, error: e.message, ...rest }
    }
  }
  api.get('/clients/:name/tables', async (ctx) => {
    needClient(ctx.req.param('name'))
    return ctx.json(await tablesView(ctx.req.param('name')))
  })
  api.put('/clients/:name/tables', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const { content } = await body(ctx, z.object({ content: z.string().max(100_000) }))
    declaredIn(content) // never save a file that cannot be read
    writeFileSync(tablesFile(name) + '.tmp', content)
    renameSync(tablesFile(name) + '.tmp', tablesFile(name))
    return ctx.json(await tablesView(name))
  })
  api.post('/clients/:name/tables/apply', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const { hash } = await body(ctx, z.object({ hash: z.string() }))
    await c.p.services.clientTables.apply(TT(), folderRef(name), declaredIn(tablesText(name)), { hash, by: ctx.get('actor') })
    return ctx.json(await tablesView(name))
  })

  // ---- Canvas editing: every change is an edit of workflow.yaml, then the compiler checks it ----
  const Edit = z.discriminatedUnion('op', [
    z.object({ op: z.literal('add-box'), use: z.string(), label: z.string().max(80).optional() }),
    z.object({ op: z.literal('connect'), from: z.string(), port: z.string().optional(), to: z.string() }),
    z.object({ op: z.literal('disconnect'), from: z.string(), port: z.string().optional(), to: z.string() }),
    z.object({ op: z.literal('delete-box'), id: z.string() }),
    z.object({ op: z.literal('set-model'), id: z.string(), model: modelSpecSchema, models: z.record(z.string(), modelSpecSchema).optional() }),
    z.object({ op: z.literal('set-input'), id: z.string(), in: z.record(z.string(), z.unknown()), over: z.string().optional() }),
    z.object({ op: z.literal('set-config'), id: z.string(), label: z.string().max(80).optional(), config: z.record(z.string(), z.unknown()) }),
  ])
  api.post('/clients/:name/edit', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const b = await body(ctx, z.object({ edit: Edit }))
    const file = join(clientDir(name), 'workflow.yaml')
    let edit = b.edit
    // an arrow from a box with one exit does not need the exit named; a box with several must say which
    if ((edit.op === 'connect' || edit.op === 'disconnect') && !edit.port) {
      const fromId = edit.from
      const from = irToGraph(readClientIr(cdir(), name), componentsOf(name)).nodes.find((n) => n.id === fromId)
      if (from && from.exits.length > 1) throw new HttpError(400, `The step ${from.label} has several exits (${from.exits.join(', ')}). Say which exit the arrow starts from.`)
      edit = { ...edit, port: from?.exits[0] ?? 'default' }
    }
    let out
    try {
      out = editWorkflowYaml(readFileSync(file, 'utf8'), edit, componentsOf(name))
      parseWorkflowYaml(out.text) // never write a file the platform could not read back
    } catch (e) {
      throw new HttpError(400, e instanceof EditError ? e.message : `The change would make workflow.yaml unreadable: ${(e as Error).message}`)
    }
    writeFileSync(file + '.tmp', out.text)
    renameSync(file + '.tmp', file)
    const ir = readClientIr(cdir(), name)
    return ctx.json({ id: out.id, notes: out.notes, ir, graph: irToGraph(ir, componentsOf(name)), check: checkClient(cdir(), name, componentsOf(name)), deployedNote: 'This changes the client folder only. Deploy as draft to run it.' })
  })

  // ---- Build it ----
  api.post('/clients/:name/builds', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    // repairs: how many more times the provider may try when checks fail; the build manager has the default
    const b = await body(ctx, ModelChoice.extend({ provider: Provider, boxes: z.union([z.literal('all'), z.array(z.string()).min(1)]).default('all'), repairs: z.number().int().min(0).max(MAX_REPAIRS).optional() }))
    try {
      const rec = scope().builds.start(name, b.boxes, forPhase(b.provider, 'implement', b, name), { repairs: b.repairs })
      c.providers.remember(b.provider)
      return ctx.json(rec, 202)
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
  })
  api.get('/builds/:id', (ctx) => {
    const r = scope().builds.get(ctx.req.param('id'))
    if (!r) throw new HttpError(404, 'That build was not found.')
    return ctx.json(r)
  })
  api.post('/builds/:id/review', async (ctx) => {
    if (!/^b[a-z0-9]{6,32}$/.test(ctx.req.param('id'))) throw new HttpError(400, 'Invalid build id.')
    const b = await body(ctx, ModelChoice.extend({ provider: Provider }))
    const r = scope().builds.get(ctx.req.param('id'))
    if (!r) throw new HttpError(404, 'That build was not found.')
    if (r.status !== 'review') throw new HttpError(409, 'Only a build waiting for review can be reviewed.')
    const request = reviewRequest(r)
    const reviewer = forPhase(b.provider, 'review', b, r.client)
    const key = `review:${TT()}:${r.id}`
    if (busy.has(key)) throw new HttpError(409, 'This build is already being reviewed.')
    busy.add(key)
    try {
      const result = await reviewer.chat(request)
      return ctx.json({ text: result.text, provider: b.provider, model: reviewer.sessionModel?.(), usage: result.usage })
    } finally {
      busy.delete(key)
    }
  })
  api.post('/builds/:id/accept', async (ctx) => {
    // the reason is needed only when a check failed; the build manager decides that
    const b = await body(ctx, z.object({ reason: z.string().max(2000).optional() }))
    try {
      const r = scope().builds.accept(ctx.req.param('id'), { reason: b.reason, by: ctx.get('actor') })
      const loaded = await loadOwn(r.client)
      return ctx.json({ build: r, loaded, check: checkClient(cdir(), r.client, componentsOf(r.client)) })
    } catch (e) {
      throw new HttpError(409, (e as Error).message)
    }
  })
  api.post('/builds/:id/reject', (ctx) => {
    try {
      return ctx.json(scope().builds.reject(ctx.req.param('id')))
    } catch (e) {
      throw new HttpError(409, (e as Error).message)
    }
  })

  // ---- Deploy as draft, and run ----
  /** The owner's answer to a prompt that changed both on screen and in the file. `seen` ties it to the two texts that were shown. */
  type PromptChoices = Record<string, { take: 'screen' | 'file'; seen: string }>
  /**
   * Takes the folder's prompt files into the prompt store. A screen edit is never replaced by a file that did not change.
   * Every file is judged before the first write, so a conflict leaves nothing half taken in.
   */
  const takePrompts = async (name: string, choices: PromptChoices) => {
    const pdir = join(clientDir(name), 'prompts')
    const note = `from clients/${clientSlug(name)}`
    const plans: { key: string; text: string; plan: PromptPlan; keepScreen?: SyncVersion }[] = []
    // what the draft used until now, for the prompts whose text a file takes the place of
    const replaced: { key: string; version: number }[] = []
    const conflicts: { key: string; id: string; version: number; screenText: string; fileText: string }[] = []
    for (const f of existsSync(pdir) ? readdirSync(pdir).filter((n) => n.endsWith('.md')) : []) {
      const key = f.slice(0, -3)
      const text = fileText(readFileSync(join(pdir, f), 'utf8'))
      const versions = await c.p.services.prompts.versions(TT(), key)
      const plan = planPrompt(versions, text, note)
      const before = currentVersion(versions)
      if (plan.action === 'import' && before) replaced.push({ key, version: before.version })
      if (plan.action !== 'conflict') {
        plans.push({ key, text, plan })
        continue
      }
      const id = createHash('sha256').update(`${plan.current.id}\n${text}`).digest('hex').slice(0, 16)
      const choice = choices[key]
      if (choice?.seen !== id) conflicts.push({ key, id, version: plan.current.version, screenText: plan.current.text, fileText: text })
      else if (choice.take === 'file') plans.push({ key, text, plan: { action: 'import' } })
      else plans.push({ key, text, plan: { action: 'keep' }, keepScreen: plan.current })
    }
    if (conflicts.length)
      throw new HttpError(409, `The text of ${conflicts.map((x) => x.key).join(', ')} changed both on screen and in the file. Open the client folder, press Deploy as draft and choose which text to keep.`, { promptConflicts: conflicts })
    const seeded: string[] = []
    const kept: string[] = []
    const add = (key: string, text: string, by: string, why: string) => c.p.services.prompts.addVersion(TT(), key, text, { by, note: why, label: 'draft' })
    for (const { key, text, plan, keepScreen } of plans) {
      if (plan.action === 'import') {
        await add(key, text, 'builder', note)
        seeded.push(key)
      } else if (plan.action === 'record') {
        await add(key, text, 'builder', note)
      } else if (plan.action === 'keep') {
        kept.push(key)
        if (!keepScreen) continue
        // the file text goes into the history first, so the same file is not asked about again; the screen text goes back on top
        await add(key, text, 'builder', note)
        await add(key, keepScreen.text, 'console', `kept the screen text of version ${keepScreen.version} over the file`)
      }
    }
    return { seeded, kept, replaced }
  }

  /** The connections the steps name that a draft would not find. A run stops at the first step that asks for one. */
  const missingSystems = async (ir: { nodes: Record<string, { config?: Record<string, unknown> }> }): Promise<string[]> => {
    const conns = await c.p.services.connections.list(TT())
    // a stand-in gets its staging copy by itself
    const there = new Set(conns.filter((x) => x.env === 'staging' || ['pglite', 'fake'].includes(x.kind)).map((x) => x.name))
    const named = Object.values(ir.nodes).flatMap((n) => (typeof n.config?.connection === 'string' && n.config.connection ? [n.config.connection] : []))
    return [...new Set(named)].filter((x) => !there.has(x))
  }

  /**
   * Gives the workspace what a blueprint needs, for the workflow it runs under here. An assistant of the blueprint
   * whose workflow is not live yet is not made: it is named in `assistants.waiting`, and the next call after the
   * workflow went live makes it.
   */
  const prepareFor = (bp: NonNullable<ReturnType<ConsoleContext['blueprints']['get']>>, workflow = bp.ir.workflow, o: { forTest?: boolean } = {}) =>
    prepareWorkspaceForBlueprint(c.p, blueprintUnder(bp, workflow), TT(), { dataDir: c.standInsDir, ...(o.forTest ? { assistants: 'leave' as const } : {}) })
  const stillWaiting = (x: Pick<Awaited<ReturnType<typeof prepareFor>>, 'assistants'> | undefined) => (x?.assistants.waiting.length ? { assistantsWaiting: x.assistants.waiting } : {})
  /** The assistants of a blueprint whose name is taken by one that answers with another workflow. It is left as it is, and that is said. */
  const answeringElsewhere = async (bp: NonNullable<ReturnType<ConsoleContext['blueprints']['get']>>, workflow: string) => {
    const have = await c.p.assistants.list(TT())
    return blueprintUnder(bp, workflow).assistants.flatMap((a) => {
      const there = have.find((x) => x.name === a.name)
      return there && there.workflow !== a.workflow ? [{ name: a.name, why: `an assistant of that name is there already and answers with the workflow "${there.workflow}", so it was left as it is` }] : []
    })
  }
  /** One entry for each name. A later one takes the place of an earlier one, which said less. */
  const oneEach = (list: { name: string; why: string }[]) => [...new Map(list.map((x) => [x.name, x])).values()]

  /**
   * Deploys a client folder as the draft: the check, the prompts, the stand-in systems and a bundle labelled draft. Used by Deploy and by a test run that finds no draft.
   * `forTest` is that second use: the collections of the folder are set up, because the run needs them, and no
   * assistant is made or changed, neither of the folder nor of its blueprint, because pressing "test" asks for none.
   */
  const deployFolder = async (name: string, choices: PromptChoices = {}, o: { forTest?: boolean } = {}) => {
    needClient(name)
    await loadOwn(name)
    const check = checkClient(cdir(), name, componentsOf(name))
    if (!check.ok) throw new HttpError(409, 'The workflow does not compile yet, so it cannot be deployed.', { check })
    if (check.needsCode.length) throw new HttpError(409, `These steps still need code: ${check.needsCode.map((n) => n.label ?? n.nodeId).join(', ')}. Use Build it first.`, { check })
    const dir = clientDir(name)
    const ir = parseWorkflowYaml(readFileSync(join(dir, 'workflow.yaml'), 'utf8'))
    // before anything is written: code that cannot be packed stops the deploy
    const code = await packCode({ workspaceDir: cdir(), client: clientSlug(name), ir }).catch((e) => {
      throw new HttpError(409, `The custom code could not be packed into the deployment. ${(e as Error).message}`)
    })
    const bpName = blueprintOf(name)
    const bp = bpName ? c.blueprints.get(bpName) : undefined
    // before anything is written: a step may not search documents this folder did not make until a person has looked
    const unsure = await searchedWithoutConfirmation(c.p, TT(), clientSlug(name), dir, Object.values(ir.nodes), bp?.knowledge.map((k) => k.name))
    if (unsure.length) {
      const named = unsure.map((n) => `"${n}"`).join(', ')
      const one = unsure.length === 1
      throw new HttpError(409, `This system searches the ${one ? 'collection' : 'collections'} ${named}, which ${one ? 'was' : 'were'} in the workspace before this folder was set up, so it is not deployed: ${one ? 'its' : 'their'} documents are what somebody else put there. Look under Knowledge. If this system is meant to search ${one ? 'it' : 'them'}, confirm that with the button, or by sending {"confirm": ${JSON.stringify(unsure)}} to POST /api/clients/${clientSlug(name)}/documents-chat, and deploy again. If not, give the ${one ? 'collection' : 'collections'} of this system another name in Ask AI and generate again.`, { confirm: unsure, folder: clientSlug(name) })
    }
    const { seeded, kept, replaced } = await takePrompts(name, choices)
    // the blueprint's stand-in systems (fake databases and web services) so a sample run can work; real connections replace them later
    const samples = bp ? await prepareFor(bp, ir.workflow, o) : undefined
    const waiting = oneEach([...(samples?.assistants.waiting ?? []), ...(bp ? await answeringElsewhere(bp, ir.workflow) : [])])
    // a draft runs against staging connections. The stand-in systems are safe to share, so they get a staging copy;
    // a real system never does: its staging connection is the owner's to set up.
    const conns = await c.p.services.connections.list(TT())
    const haveStaging = new Set(conns.filter((x) => x.env === 'staging').map((x) => x.name))
    const needsStaging: string[] = []
    for (const x of conns.filter((y) => y.env === 'live' && !haveStaging.has(y.name))) {
      if (['pglite', 'fake'].includes(x.kind)) await c.p.services.connections.upsert(TT(), { ...x, env: 'staging' })
      else needsStaging.push(x.name)
    }
    needsStaging.push(...(await missingSystems(ir)).filter((x) => !needsStaging.includes(x)))
    // the folder's collections of documents and chat assistants (knowledge.yaml, assistants.yaml); nothing for a folder with neither
    const documentsAndChat = await setUpDocumentsChat(c.p, TT(), clientSlug(name), dir, { known: bp?.knowledge.map((k) => k.name), ...(o.forTest ? { assistants: 'leave' as const } : {}) })
    const bundle = await c.p.services.deployments.createBundle(TT(), { workflow: ir.workflow, ir, codeRef: c.projects.codeRef(TT(), clientSlug(name)), code, by: 'console', promptLabel: 'draft' })
    await c.p.services.deployments.setLabel(TT(), ir.workflow, 'draft', bundle.id, { by: 'console' })
    c.projects.recordRun({ kind: 'deploy', client: clientSlug(name), workspace: TT(), workflow: ir.workflow, bundleId: bundle.id })
    return { workflow: ir.workflow, bundleId: bundle.id, promptsSeeded: seeded, promptsKept: kept, promptsReplaced: replaced, needsStaging, ...(samples ? { sampleSystems: samples.systems } : {}), ...(waiting.length ? { assistantsWaiting: waiting } : {}),...(documentsAndChat ? { documentsAndChat } : {}) }
  }
  api.post('/clients/:name/deploy', async (ctx) => {
    const b = await body(ctx, z.object({ promptChoices: z.record(z.string(), z.object({ take: z.enum(['screen', 'file']), seen: z.string() })).optional() }))
    return ctx.json(await deployFolder(ctx.req.param('name'), b.promptChoices), 201)
  })

  /** Stores a sample's attachments the way email ingress does: the files go to storage first, the run holds a reference. */
  const stageInput = async (raw: Record<string, unknown>) => {
    const input: Record<string, any> = { ...raw }
    if (Array.isArray(input.attachments)) {
      const staged = []
      for (const a of input.attachments as any[]) {
        if (a && typeof a.data === 'string') {
          const filename = safeFileName(String(a.filename ?? ''))
          const ref = `${TT()}/console/${createHash('sha256').update(String(input.messageId ?? a.filename) + a.data).digest('hex').slice(0, 12)}/${filename}`
          // a file picked on screen comes as base64, a sample's document as its text
          const data = a.encoding === 'base64' ? new Uint8Array(Buffer.from(a.data, 'base64')) : a.data
          await scopedDocuments(c.p.documents, TT()).put(ref, data, { contentType: a.contentType })
          await c.p.root.forTenant(TT()).query('insert into documents (tenant_id, key, filename, content_type, size) values ($1,$2,$3,$4,$5) on conflict do nothing', [TT(), ref, filename, a.contentType, data.length])
          staged.push({ filename, contentType: a.contentType, ref })
        } else if (a && typeof a.ref === 'string' && !a.ref.startsWith(`${TT()}/`)) {
          // a made-up reference such as "sample-ref-1" names no stored file: say so before the run, not as a storage error inside it
          throw new HttpError(400, `The attachment "${a.filename ?? a.ref}" in this sample points at "${a.ref}", which is not a stored file. In tests/cases.yaml give it the document's text in "data" (with contentType text/plain) instead of "ref", or start the interview from a blueprint, which brings sample files.`)
        } else staged.push(a)
      }
      input.attachments = staged
    }
    return input
  }
  const startRun = async (workflow: string, input: Record<string, unknown>, label: string, client?: string, test = false, turn: { customer?: string; kind?: 'chat' } = {}) => {
    const r = await c.p.services.ingress.api(TT(), workflow, await stageInput(input), { label, test, ...turn, requestId: `console-${test ? 'test-' : ''}${Date.now()}-${Math.random().toString(36).slice(2, 6)}` })
    c.projects.recordRun({ kind: 'run', client: client ?? workflow, workspace: TT(), workflow, runId: (r as any)?.runId ?? (r as any)?.id })
    return r as { runId: string }
  }

  api.post('/clients/:name/run', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const b = await body(ctx, z.object({ input: z.record(z.string(), z.unknown()) }))
    const ir = readClientIr(cdir(), name)
    const labels = await c.p.services.deployments.labels(TT(), ir.workflow)
    if (!labels.draft) throw new HttpError(409, 'Deploy the workflow as a draft first.')
    return ctx.json(await startRun(ir.workflow, b.input, 'draft', clientSlug(name)), 202)
  })

  // ---- Test runs: one place that knows where a workflow's samples are, deploys a draft when there is none, and says what happened ----
  type Blueprint = NonNullable<ReturnType<ConsoleContext['blueprints']['get']>>
  type Source = { kind: 'folder'; name: string; dir: string; blueprint?: string } | { kind: 'blueprint'; bp: Blueprint; dir: string } | { kind: 'deployed' }
  const sourceOf = (workflow: string): Source => {
    if (existsSync(cdir())) {
      for (const n of readdirSync(cdir())) {
        const dir = join(cdir(), n)
        if (!statSync(dir).isDirectory() || !existsSync(join(dir, 'workflow.yaml'))) continue
        try {
          if (readClientIr(cdir(), n).workflow === workflow) return { kind: 'folder', name: n, dir, blueprint: blueprintOf(n) }
        } catch {
          /* a folder whose workflow.yaml does not read is not a match */
        }
      }
    }
    const bp = c.blueprints.get(workflow)
    return bp ? { kind: 'blueprint', bp, dir: bp.dir } : { kind: 'deployed' }
  }
  /**
   * What a test run or a try sets up before its run, and which assistants it leaves waiting. A test makes what the run
   * needs to answer and no assistant, neither of a blueprint nor of a folder: an assistant is something customers or
   * another product can reach, so it is made when the workflow is made live, or by Deploy. The example of a blueprint
   * gets everything else the blueprint brings, each time. A folder got that when it was deployed, and a person may have
   * changed it since, so nothing of it is set up again here. `deployed` says that this test has just deployed the
   * folder, and that answer names the folder's own waiting assistants already.
   */
  const prepareTest = async (src: Source, workflow: string, deployed = false): Promise<{ name: string; why: string }[]> => {
    if (src.kind === 'blueprint') return (await prepareFor(src.bp, undefined, { forTest: true })).assistants.waiting
    if (src.kind !== 'folder') return []
    const bp = src.blueprint ? c.blueprints.get(src.blueprint) : undefined
    const ofBlueprint = bp?.assistants.length
      ? [...(await prepareBlueprintAssistants(c.p, blueprintUnder(bp, workflow), TT(), { leave: true })).waiting, ...(await answeringElsewhere(bp, workflow))]
      : []
    const ofFolder = deployed ? [] : await assistantsOfFolderNotMade(c.p, TT(), src.dir)
    return oneEach([...ofFolder, ...ofBlueprint])
  }
  /**
   * A test run or a try of a workflow that is the chat of an assistant: what it is started with. The request gives the
   * message (and a customer key, and earlier messages of the customer). The settings of the assistant are read here, by
   * the server, and never from the request: from the assistant of this workspace that answers with the workflow, else
   * from `assistants.yaml` of its folder, else from its blueprint. The run is then started as a turn of a conversation,
   * which is the only way the assistant box takes settings. No assistant and no conversation is made.
   * A workflow that does not start with the chat gives nothing back, and is run as before.
   */
  const chatTurnOf = async (workflow: string, ir: { nodes: Record<string, { use: string }> }, given: Record<string, unknown>): Promise<ChatTry | undefined> => {
    if (!Object.values(ir.nodes).some((n) => n.use === 'triggers/chat')) return undefined
    if (given.settings !== undefined) throw new HttpError(400, 'The settings of an assistant are not taken from a request. Send the message only: the test answers with the settings of the assistant of this workflow.', { refusal: 'settings-in-input' })
    if (typeof given.message !== 'string' || !given.message.trim()) throw new HttpError(400, 'A test of a chat needs a "message": what the customer writes.', { refusal: 'no-message' })
    const src = sourceOf(workflow)
    const bp = src.kind === 'blueprint' ? src.bp : src.kind === 'folder' && src.blueprint ? c.blueprints.get(src.blueprint) : undefined
    const places: [ChatTry['settingsFrom'], { name: string; settings: Record<string, unknown> }[]][] = [
      ['workspace', (await c.p.assistants.list(TT())).filter((a) => a.workflow === workflow).map((a) => ({ name: a.name, settings: a.settings as unknown as Record<string, unknown> }))],
      ['folder', src.kind === 'folder' ? assistantsOfFolderFor(src.dir, workflow) : []],
      ['blueprint', bp ? blueprintUnder(bp, workflow).assistants.filter((a) => a.workflow === workflow).map((a) => ({ name: a.name, settings: a.settings })) : []],
    ]
    const [from, found] = places.find(([, list]) => list.length) ?? ['workspace', []]
    if (!found.length) throw new HttpError(409, 'This workflow is the chat of an assistant, and no assistant answers with it: none in this workspace, in the files of its folder or in its blueprint. Add the assistant first.', { refusal: 'no-assistant' })
    if (found.length > 1) throw new HttpError(409, `More than one assistant answers with this workflow (${found.map((a) => a.name).join(', ')}), each with settings of its own. Try the one you mean in its test chat on the Assistants screen.`, { refusal: 'several-assistants' })
    let settings: Record<string, unknown>
    try {
      settings = c.p.assistants.deps.settings(found[0]!.settings) as unknown as Record<string, unknown>
    } catch (e) {
      throw new HttpError(409, `The settings of the assistant "${found[0]!.name}" are not right: ${(e as Error).message}`, { refusal: 'assistant-settings' })
    }
    // earlier messages of the customer, as a sample writes them, or turns as a run keeps them
    const history = (Array.isArray(given.history) ? given.history : []).flatMap((h) => (typeof h === 'string' ? [{ role: 'customer', text: h }] : h && typeof h === 'object' ? [h] : []))
    const customer = typeof given.customer === 'string' && given.customer.trim() ? given.customer.trim() : undefined
    return { input: { assistant: found[0]!.name, settings, conversation: '', message: given.message, history, misses: 0 }, ...(customer ? { customer } : {}), assistant: found[0]!.name, settingsFrom: from }
  }
  /** The version of an example that a test starts from, when it was made from the example that comes with Code Hands AI (`local` is the first start). */
  const exampleInUse = async (bp: Blueprint) => {
    const labels = await c.p.services.deployments.labels(TT(), bp.ir.workflow)
    const at = labels.draft ?? labels.staging ?? labels.live
    const now = at && (await c.p.services.deployments.get(TT(), at.bundleId))
    return now && (now.codeRef === 'local' || now.codeRef === `blueprint:${bp.meta.name}`) ? now : undefined
  }
  /** What the files of a workflow have that its draft does not: a test runs the draft, so the screens say it. The same for an example that a newer Code Hands AI changed. */
  const draftBehind = async (workflow: string) => {
    const src = sourceOf(workflow)
    if (src.kind === 'blueprint') {
      const now = await exampleInUse(src.bp)
      return now && stableStringify(now.ir) !== stableStringify(src.bp.ir) ? { example: true, folder: '', bundleId: now.id, files: [], models: [] } : null
    }
    if (src.kind !== 'folder') return null
    const at = (await c.p.services.deployments.labels(TT(), workflow)).draft
    const draft = at && (await c.p.services.deployments.get(TT(), at.bundleId))
    if (!draft) return null
    const files = await filesAheadOf(draft, src.name, src.dir, (key) => c.p.services.prompts.versions(TT(), key))
    // a model chosen on screen lives in the draft only, so a deploy from the files takes the one of the files again
    const models = Object.entries(draft.tuning.nodeConfig).filter(([id, x]) => x.model !== undefined && draft.ir.nodes[id]).map(([id]) => draft.ir.nodes[id].label ?? id)
    return files.length ? { folder: src.name, bundleId: draft.id, files, models } : null
  }
  const expectedOf = (e: unknown, answered = false): { status?: 'finished' | 'waiting' | 'failed'; text: string } => {
    // the one word that the form used to write
    if (typeof e === 'string') return ['finished', 'waiting', 'failed'].includes(e.trim().toLowerCase()) ? expectedOf({ status: e.trim().toLowerCase() }, answered) : { text: e }
    const st = (e as any)?.status
    // a generated case says in its own words what should happen; the status alone is the fallback
    const own = typeof (e as any)?.text === 'string' && (e as any).text.trim() ? `Expected: ${(e as any).text.trim()}` : undefined
    // nobody answers for the person in a test on screen, so it stops where the person is asked
    if (answered && st === 'finished') return { status: 'waiting', text: 'Expected: it waits for a person. The answer in this case is not given for you.' }
    if (st === 'waiting') return { status: 'waiting', text: own ?? 'Expected: it waits for a person.' }
    if (st === 'finished') return { status: 'finished', text: own ?? 'Expected: it finishes without a person.' }
    if (st === 'failed') return { status: 'failed', text: own ?? 'Expected: it fails.' }
    return { text: own ?? '' }
  }
  interface Sample { id: string; label: string; input: Record<string, unknown>; expectedStatus?: string; expected: string; madeUp: boolean }
  const samplesOf = async (src: Source): Promise<Sample[]> => {
    if (src.kind === 'deployed') return []
    const bpName = src.kind === 'blueprint' ? src.bp.meta.name : src.blueprint
    const holder = { dir: src.dir, meta: { name: src.kind === 'blueprint' ? src.bp.meta.name : `client-${src.name}` } }
    const nodes = Object.values((src.kind === 'blueprint' ? src.bp.ir : readClientIr(cdir(), src.name)).nodes)
    const trig = nodes.find((n) => n.use.startsWith('triggers/'))
    const schema = trig ? (src.kind === 'folder' ? componentsOf(src.name) : c.p.registry).get(trig.use)?.input : undefined
    // does the input have the shape the trigger takes? (attachments are checked as the references they become)
    const fits = (input: Record<string, unknown>) => {
      if (!schema) return true
      const probe = Array.isArray(input.attachments) ? { ...input, attachments: (input.attachments as any[]).map((a) => ({ filename: a?.filename ?? 'f', contentType: a?.contentType ?? 'text/plain', ref: 'x' })) } : input
      return schema.safeParse(probe).success
    }
    const good: Sample[] = []
    const odd: Sample[] = []
    for (const x of sampleCases(src.dir)) {
      const e = expectedOf(x.expect, x.answered)
      let input: Record<string, unknown>
      try {
        input = (await resolveFiles(c.p, holder, TT(), x.input)) as Record<string, unknown>
      } catch (err) {
        c.p.log.warn('a sample case was left out', { case: x.name, error: (err as Error).message })
        continue
      }
      const ok = fits(input)
      ;(ok ? good : odd).push({ id: `case:${x.index}`, label: `${x.madeUp ? x.name : `${bpName ? 'Blueprint sample' : 'Test case'}: ${x.name}`}${ok ? '' : ' (may not fit what the trigger takes)'}`, input, expectedStatus: e.status, expected: e.text, madeUp: x.madeUp })
    }
    const mails: Sample[] = []
    // a folder that reads orders from email and has no usable case: the synthetic order emails of the demo. Another
    // workflow gets none, because an order would say nothing about it.
    if (!good.length && !bpName && trig?.use === 'triggers/email' && nodes.some((n) => n.use === 'agents/read-order')) loadEmails().forEach((m, i) => mails.push({ id: `email:${i}`, label: `Synthetic email: ${m.subject}`, input: m as any, expected: '', madeUp: false }))
    const out = [...good, ...mails, ...odd]
    return out
  }

  api.get('/clients/:name/samples', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    return ctx.json(await samplesOf({ kind: 'folder', name: clientSlug(name), dir: clientDir(name), blueprint: blueprintOf(name) }))
  })

  const onCases = <T>(f: () => T): T => {
    try {
      return f()
    } catch (e) {
      throw e instanceof EditError ? new HttpError(409, e.message) : e
    }
  }
  const writeCases = (dir: string, content: string) => {
    const casesFile = join(dir, 'tests', 'cases.yaml')
    mkdirSync(join(dir, 'tests'), { recursive: true })
    writeFileSync(casesFile + '.tmp', content)
    renameSync(casesFile + '.tmp', casesFile)
  }
  const changeCases = (name: string, index: string, was: string, change: (text: string, at: { index: number; name: string }) => string) => {
    const dir = clientDir(name)
    const casesFile = join(dir, 'tests', 'cases.yaml')
    const text = existsSync(casesFile) ? readFileSync(casesFile, 'utf8') : ''
    writeCases(dir, onCases(() => change(text, { index: Number(index), name: was })))
  }

  api.post('/clients/:name/cases', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const b = await body(
      ctx,
      z.object({
        name: z.string().trim().min(1).max(120),
        description: z.string().trim().max(300).optional(),
        input: z.record(z.string(), z.unknown()),
        expect: z.union([z.string(), z.record(z.string(), z.unknown())]).optional(),
        /** Refuse a name that is taken, in place of changing that case. */
        fresh: z.boolean().optional(),
      }),
    )
    const { fresh, ...entry } = b
    const dir = clientDir(name)
    const casesFile = join(dir, 'tests', 'cases.yaml')
    const existing = existsSync(casesFile) ? readFileSync(casesFile, 'utf8') : undefined
    const { content, replaced } = onCases(() => upsertCaseYaml(existing, entry))
    if (fresh && replaced) throw new HttpError(409, `There is already a test case called "${b.name}". Choose another name, or edit that one.`)
    writeCases(dir, content)
    return ctx.json({ replaced, cases: casesOf(name) }, replaced ? 200 : 201)
  })

  const caseIndex = z.coerce.number().int().min(0)
  api.get('/clients/:name/cases/:index', (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const at = caseIndex.safeParse(ctx.req.param('index'))
    const found = at.success ? caseForEdit(clientDir(name), at.data) : undefined
    if (!found) throw new HttpError(404, 'That test case is not in this workflow any more. Reload the page.')
    return ctx.json(found)
  })
  /** `was` is the name the case had when it was opened: a file that changed in the meantime is not written over. */
  api.put('/clients/:name/cases/:index', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const b = await body(ctx, z.object({ was: z.string(), name: z.string().trim().min(1).max(120), input: z.record(z.string(), z.unknown()).optional(), expect: z.union([z.string(), z.record(z.string(), z.unknown()), z.null()]).optional() }))
    const { was, ...change } = b
    changeCases(name, ctx.req.param('index'), was, (text, at) => editCaseYaml(text, at, change))
    return ctx.json({ cases: casesOf(name) })
  })
  api.delete('/clients/:name/cases/:index', (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    changeCases(name, ctx.req.param('index'), ctx.req.query('was') ?? '', removeCaseYaml)
    return ctx.json({ cases: casesOf(name) })
  })

  /** Copies the blueprint's sample cases and fixtures into a folder that has none a run can use. Never overwrites a case the owner wrote. */
  api.post('/clients/:name/add-samples', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const dir = clientDir(name)
    const bpName = blueprintOf(name)
    if (!bpName) throw new HttpError(409, 'This folder did not start from a blueprint, so there are no ready-made samples to add. Add a test case with a real input to tests/cases.yaml, or start a new interview and give one real example.')
    const bp = c.blueprints.get(bpName)
    if (!bp) throw new HttpError(404, `The blueprint ${bpName} is not in this version of Code Hands AI, so its samples cannot be added.`)
    if (hasUsableCases(dir)) return ctx.json({ added: [], fixtures: [], note: 'This folder already has sample cases, so nothing was added.' })
    const casesFile = join(dir, 'tests', 'cases.yaml')
    const existing = existsSync(casesFile) ? readFileSync(casesFile, 'utf8') : undefined
    const files = blueprintSampleFiles(readBlueprintSamples(bp.dir), existing)
    const fixtures: string[] = []
    let added: string[] = []
    for (const f of files) {
      const full = join(dir, f.path)
      if (f.path === 'tests/cases.yaml') {
        const before = new Set(readCases(dir).map((x) => String(x?.name)))
        mkdirSync(join(dir, 'tests'), { recursive: true })
        writeFileSync(full, f.content)
        added = readCases(dir).map((x) => String(x?.name)).filter((n) => !before.has(n))
      } else if (!existsSync(full)) {
        mkdirSync(join(full, '..'), { recursive: true })
        writeFileText(full, f.content)
        fixtures.push(f.path)
      }
    }
    return ctx.json({ added, fixtures, note: added.length ? `Added ${added.length} sample case${added.length === 1 ? '' : 's'} from the ${bp.meta.title} blueprint.` : 'Nothing to add.' })
  })

  /** Deploys the blueprint's own workflow as the draft of this workspace (the demo workspace already has it live). */
  const deployBlueprintDraft = async (bp: Blueprint, o: { forTest?: boolean } = {}) => {
    const s = c.p.services
    // a newer example keeps the prompts and the models that were chosen for the one in use
    const now = await exampleInUse(bp)
    const prepared = await prepareFor(bp, undefined, o)
    const seeded: string[] = []
    for (const [key, text] of Object.entries(bp.prompts)) {
      const have = await s.prompts.versions(TT(), key)
      if (!have.length) {
        await s.prompts.addVersion(TT(), key, text, { by: 'builder', note: `from the ${bp.meta.name} blueprint`, label: 'draft' })
        seeded.push(key)
      }
    }
    const bundle = await s.deployments.createBundle(TT(), { workflow: bp.ir.workflow, ir: bp.ir, codeRef: `blueprint:${bp.meta.name}`, by: 'console', promptLabel: 'draft', ...(now ? { tuning: { prompts: { ...(await s.prompts.snapshot(TT(), 'draft')), ...now.tuning.prompts }, nodeConfig: Object.fromEntries(Object.entries(now.tuning.nodeConfig).filter(([id]) => bp.ir.nodes[id])), runWith: now.tuning.runWith ?? null } } : {}) })
    await s.deployments.setLabel(TT(), bp.ir.workflow, 'draft', bundle.id, { by: 'console' })
    return { workflow: bp.ir.workflow, bundleId: bundle.id, promptsSeeded: seeded, ...stillWaiting(prepared) }
  }
  /** A draft and a staging run use staging connections. The stand-in systems are safe to share, so they get a staging copy. */
  const stagingCopies = async () => {
    const conns = await c.p.services.connections.list(TT())
    const have = new Set(conns.filter((x: any) => x.env === 'staging').map((x: any) => x.name))
    for (const x of conns.filter((y: any) => y.env === 'live' && !have.has(y.name) && ['pglite', 'fake'].includes(y.kind))) await c.p.services.connections.upsert(TT(), { ...x, env: 'staging' })
  }
  /** Real systems (anything but the stand-ins) that a test run would call: it does so only when the owner says so, and never on live. */
  const realSystemsUsed = async (ir: unknown, label: string) => {
    const env = ['draft', 'staging'].includes(label) ? 'staging' : 'live'
    const text = JSON.stringify(ir)
    return (await c.p.services.connections.list(TT())).filter((x: any) => x.env === env && !['pglite', 'fake'].includes(x.kind) && text.includes(JSON.stringify(x.name))).map((x: any) => x.name as string)
  }

  /**
   * Deploys a draft of a workflow that has none, from its folder or its blueprint, for a test. From a folder it
   * sets up the folder's collections and makes no assistant; `documentsAndChat` says what it did and what waits.
   */
  const makeDraft = async (src: Source): Promise<{ bundleId: string; promptsSeeded: string[]; assistantsWaiting?: { name: string; why: string }[]; documentsAndChat?: DocumentsChatSetup }> => {
    if (src.kind === 'blueprint') return deployBlueprintDraft(src.bp, { forTest: true })
    if (src.kind === 'deployed') throw new HttpError(409, 'This workflow has no draft and Code Hands AI has no files to deploy one from.', { refusal: 'cannot-deploy' })
    try {
      return await deployFolder(src.name, {}, { forTest: true })
    } catch (e) {
      if (e instanceof HttpError) throw new HttpError(409, `The test could not deploy a draft first. ${e.message}`, { ...e.extra, refusal: 'cannot-deploy' })
      throw e
    }
  }

  api.get('/workflows/:name/samples', async (ctx) => {
    const name = ctx.req.param('name')
    const src = sourceOf(name)
    const samples = await samplesOf(src)
    const labels = Object.keys(await c.p.services.deployments.labels(TT(), name))
    return ctx.json({
      source: src.kind,
      folder: src.kind === 'folder' ? src.name : undefined,
      blueprint: src.kind === 'blueprint' ? src.bp.meta.name : src.kind === 'folder' ? src.blueprint ?? null : null,
      labels,
      samples: samples.map(({ input: _i, ...x }) => x),
      canAddSamples: src.kind === 'folder' && !!src.blueprint && !hasUsableCases(src.dir),
      behind: await draftBehind(name),
    })
  })

  /** Makes the example as it comes with this Code Hands AI the draft. What is live stays live until somebody moves it. */
  api.post('/workflows/:name/example', async (ctx) => {
    const src = sourceOf(ctx.req.param('name'))
    if (src.kind !== 'blueprint') throw new HttpError(404, 'There is no example with this name, or it has files of its own. Change those files instead.')
    return ctx.json(await deployBlueprintDraft(src.bp), 201)
  })

  api.post('/workflows/:name/test-run', async (ctx) => {
    const name = ctx.req.param('name')
    const b = await body(ctx, z.object({ sample: z.string().optional(), input: z.record(z.string(), z.unknown()).optional(), label: z.enum(['draft', 'staging', 'live']).optional(), allowStaging: z.boolean().optional() }))
    const src = sourceOf(name)
    const samples = await samplesOf(src)
    const picked = b.sample ? samples.find((x) => x.id === b.sample) : samples[0]
    if (b.sample && !picked) throw new HttpError(404, 'That sample is not in this workflow any more. Reload the page and pick another.', { refusal: 'no-sample' })
    const input = b.input ?? picked?.input
    if (!input) throw new HttpError(409, src.kind === 'folder' && src.blueprint ? 'This folder has no sample to run yet. Use "Add the blueprint\'s sample cases".' : 'There is no sample input for this workflow yet. Add a test case with a real input, or start an interview and give one real example.', { refusal: 'no-sample' })
    const labels = await c.p.services.deployments.labels(TT(), name)
    const label = b.label ?? 'draft'
    let deployed: Awaited<ReturnType<typeof makeDraft>> | undefined
    if (!labels[label]) {
      if (label !== 'draft') throw new HttpError(409, `There is no ${label} deployment of this workflow yet. Run the test on the draft, or move the draft to ${label} on the Deployments screen first.`, { refusal: 'not-deployed' })
      deployed = await makeDraft(src)
    }
    const waiting = await prepareTest(src, name, !!deployed)
    if (label !== 'live') await stagingCopies()
    const bundleId = deployed?.bundleId ?? (await c.p.services.deployments.labels(TT(), name))[label]?.bundleId
    const bundle = bundleId ? await c.p.services.deployments.get(TT(), bundleId) : undefined
    const real = bundle ? await realSystemsUsed(bundle.ir, label) : []
    // on draft and staging the connections are the test ones, which the owner may choose to use; live ones are never used by a test
    if (real.length && !(b.allowStaging && label !== 'live'))
      throw new HttpError(409, label === 'live'
        ? `A test run never calls a real system, and this workflow is connected to ${real.join(', ')}. Run the test on the draft instead.`
        : `A test run does not call a real system unless you say so. This workflow's test connections are real: ${real.join(', ')}.`, { refusal: 'real-system', systems: real })
    // the chat of an assistant is run as one turn, with the settings the server reads for it
    const turn = bundle ? await chatTurnOf(name, bundle.ir, input) : undefined
    const r = await startRun(name, turn?.input ?? input, label, src.kind === 'folder' ? src.name : undefined, true, turn ? { kind: 'chat', ...(turn.customer ? { customer: turn.customer } : {}) } : {})
    // what the deploy of this test set up besides the workflow, so nothing appears in the workspace without a word
    return ctx.json({ runId: r.runId, label, ...(turn ? { chat: { assistant: turn.assistant, settingsFrom: turn.settingsFrom } } : {}), deployedNow: !!deployed, promptsSeeded: deployed?.promptsSeeded ?? [], ...(deployed?.documentsAndChat ? { documentsAndChat: deployed.documentsAndChat } : {}), sample: picked ? { id: picked.id, label: picked.label, expectedStatus: picked.expectedStatus ?? null, expected: picked.expected, madeUp: picked.madeUp } : null, ...(waiting.length ? { assistantsWaiting: waiting } : {}) }, 202)
  })

  /**
   * After a workflow went live: makes the chat assistants of its blueprint that were waiting for that, and says which
   * are still waiting and why. The move itself is the API's route, and the screens call this one right after it.
   * A workflow that came from no blueprint, or from one without assistants, has nothing to do here.
   * An assistant that a person removed from this workspace is not made again, however often this is asked: it is
   * named in `removed` (left out of the answer when there is none), and it is in neither of the other two lists.
   */
  api.post('/workflows/:name/assistants', async (ctx) => {
    const name = ctx.req.param('name')
    const src = sourceOf(name)
    const from = src.kind === 'blueprint' ? src.bp.meta.name : src.kind === 'folder' ? src.blueprint : undefined
    const bp = from ? c.blueprints.get(from) : undefined
    if (!bp?.assistants.length) return ctx.json({ made: [], waiting: [] })
    const under = blueprintUnder(bp, name)
    // a workflow that was never deployed here: the workspace did not take the blueprint, and it is left as it is
    if (!Object.keys(await c.p.services.deployments.labels(TT(), name)).length)
      return ctx.json({ made: [], waiting: under.assistants.map((a) => ({ name: a.name, why: `the workflow "${name}" is not live in this workspace yet` })) })
    // only the assistants: the rest of the blueprint was set up when the draft was deployed, and may have been changed since
    await seedAssistantPrompts(c.p, under, TT(), 'blueprint')
    const { made, waiting, removed } = await prepareBlueprintAssistants(c.p, under, TT())
    return ctx.json({ made, waiting: oneEach([...waiting, ...(await answeringElsewhere(bp, name))]), ...(removed?.length ? { removed } : {}) })
  })

  /** What a run did, in plain words (the test result panel polls this). */
  api.get('/runs/:id/outcome', async (ctx) => {
    const view = await c.p.services.runs.get(TT(), ctx.req.param('id'))
    if (!view) throw new HttpError(404, 'That run was not found.')
    const bundle = view.run.bundleId ? await c.p.services.deployments.get(TT(), view.run.bundleId) : undefined
    const outcome = describeOutcome(view as any, bundle?.ir as any)
    let comparison
    if (outcome.kind === 'finished' && ctx.req.query('compare') === 'previous') {
      // Compare records only. A test must never start another run just to check its output.
      const db = c.p.root.forTenant(TT())
      const [previous] = await db.query(
        `select prev.id from runs cur join runs prev on prev.tenant_id = cur.tenant_id
         and prev.workflow = cur.workflow and prev.bundle_id = cur.bundle_id and prev.input = cur.input
         and prev.meta->>'label' = cur.meta->>'label'
         where cur.id = $1 and cur.dedupe_key like 'api:console-test-%' and prev.dedupe_key like 'api:console-test-%'
         and prev.status = 'finished' and prev.created_at < cur.created_at order by prev.created_at desc limit 1`,
        [view.run.id],
      )
      const before = previous && await c.p.services.runs.get(TT(), previous.id)
      if (before) {
        const signature = (v: typeof view) => stableStringify({
          output: v.run.output,
          // by box and visit: items a for-each takes at once start in any order
          steps: [...v.nodes].sort((a, b) => a.nodeId.localeCompare(b.nodeId) || a.visit - b.visit).map((n) => [n.nodeId, n.visit, n.status, n.port, n.output]),
        })
        comparison = { runId: before.run.id, match: signature(before) === signature(view) }
      }
    }
    // the steps and the checks of the sample the test started from
    const from = /^case:(\d+)$/.exec(ctx.req.query('sample') ?? '')
    const src = from && outcome.kind !== 'running' ? sourceOf(view.run.workflow) : undefined
    const said = src && src.kind !== 'deployed' ? readCases(src.dir)[Number(from![1])] : undefined
    const untilPerson = outcome.kind === 'waiting' && Array.isArray(said?.answers) && said.answers.length > 0
    const problems = said ? caseProblems(said.expect, view.nodes, (id) => bundle?.ir.nodes[id]?.label ?? id, untilPerson) : []
    return ctx.json({ ...outcome, workflow: view.run.workflow, comparison, problems, untilPerson })
  })

  // ---- Repeat score: how often the same test gave the same result, from the records only ----
  /**
   * This test run and the earlier test runs with the same input, deployment and label (as the comparison above matches
   * them), scored box by box: how many ended the same way, took the same path, and gave the same answer, and why a box
   * that differed did (an earlier box, an outside system, the model, or its own code). It never starts a run: pressing
   * Run it again is how a person adds one.
   */
  api.get('/runs/:id/repeat-score', async (ctx) => {
    const last = Math.min(10, Math.max(2, Number(ctx.req.query('last') ?? 5) || 5))
    const view = await c.p.services.runs.get(TT(), ctx.req.param('id'))
    if (!view) throw new HttpError(404, 'That run was not found.')
    const db = c.p.root.forTenant(TT())
    const earlier = await db.query(
      `select prev.id from runs cur join runs prev on prev.tenant_id = cur.tenant_id
       and prev.workflow = cur.workflow and prev.bundle_id = cur.bundle_id and prev.input = cur.input
       and prev.meta->>'label' = cur.meta->>'label'
       where cur.id = $1 and cur.dedupe_key like 'api:console-test-%' and prev.dedupe_key like 'api:console-test-%'
       and prev.status in ('finished', 'failed', 'waiting') and prev.created_at < cur.created_at order by prev.created_at desc limit $2`,
      [view.run.id, last - 1],
    )
    const views = [view, ...(await Promise.all(earlier.map((r: any) => c.p.services.runs.get(TT(), r.id))))].filter(Boolean).reverse()
    if (views.length < 2) return ctx.json({ runs: 1, runIds: [view.run.id], enough: false, headline: 'There is no earlier test with the same input and deployment yet. Run it again to see whether it gives the same result.' })
    const bundle = view.run.bundleId ? await c.p.services.deployments.get(TT(), view.run.bundleId) : undefined
    return ctx.json({ runIds: views.map((v) => v!.run.id), enough: true, ...repeatScore(views as any, bundle?.ir as any) })
  })

  playgroundRoutes(api, c, {
    TT, models: stepModels, realSystemsUsed, missingSystems, stageInput, chatTurnOf,
    samples: async (name) => samplesOf(sourceOf(name)),
    makeDraft: async (name) => makeDraft(sourceOf(name)),
    prepare: async (name, deployed) => {
      const waiting = await prepareTest(sourceOf(name), name, deployed)
      await stagingCopies()
      return waiting
    },
    fromFolder: (name) => sourceOf(name).kind === 'folder',
    titleOf: (name) => {
      const src = sourceOf(name)
      return src.kind === 'folder' ? src.name : name
    },
    draftBehind,
  })

  // ---- Rerun from one box of a finished run ----
  /** What a box of a run used: the prompt texts (the versions it really ran with) and the model it called. */
  const boxOfRun = async (runId: string, nodeId: string) => {
    const db = c.p.root.forTenant(TT())
    const run = (await db.query('select id, workflow, status, bundle_id from runs where id = $1', [runId]))[0]
    if (!run) throw new HttpError(404, 'That run was not found.')
    const nr = await db.query('select node_id, status, model, prompt_versions from node_runs where run_id = $1 and node_id = $2 order by visit', [runId, nodeId])
    if (!nr.length) throw new HttpError(404, 'This step did not run in that run, so there is nothing to rerun from it.')
    const ids = [...new Set(nr.flatMap((n: any) => (Array.isArray(n.prompt_versions) ? (n.prompt_versions as string[]) : [])))]
    // a customer's text that was used instead of the prompt is the text this box ran with
    const rows = ids.length ? await db.query(`select id, key, version, text from prompt_versions where id = any($1::text[]) union all select id, key, version, text from prompt_layers where id = any($1::text[]) and mode = 'replace'`, [ids]) : []
    return { run, model: (nr.find((n: any) => n.model)?.model as string | undefined) ?? null, prompts: rows.map((r: any) => ({ key: r.key as string, version: r.version as number, text: r.text as string })) }
  }
  // ---- Real test cases of a box, saved from a run ----
  /** The client folder of a run's workflow, and the boxes of that run whose code lives in the folder (the ones that can keep real cases). */
  const caseBoxesOf = async (runId: string) => {
    const view = await c.p.services.runs.get(TT(), runId)
    if (!view) throw new HttpError(404, 'That run was not found.')
    const src = sourceOf(view.run.workflow)
    if (src.kind !== 'folder') return { view, client: null as string | null, boxes: [] as { id: string; use: string; dir: string }[] }
    const ir = readClientIr(cdir(), src.name)
    const boxes = Object.entries(ir.nodes)
      .map(([id, n]) => ({ id, use: n.use, dir: join(src.dir, 'components', ...n.use.split('/')) }))
      .filter((b) => existsSync(join(b.dir, 'component.ts')))
    return { view, client: src.name, boxes }
  }
  api.get('/runs/:id/case-boxes', async (ctx) => {
    const { client, boxes } = await caseBoxesOf(ctx.req.param('id'))
    return ctx.json({ client, boxes: boxes.map((b) => b.id) })
  })
  /** Saves what one box got and gave in this run as a real test case of that box, then runs the box's cases with the code as it is. */
  api.post('/runs/:id/boxes/:node/case', async (ctx) => {
    const b = await body(ctx, z.object({ visit: z.number().int().min(1).optional(), name: z.string().max(120).optional(), ignore: z.array(z.string().max(200)).max(50).optional(), keepHiddenValues: z.boolean().optional() }))
    const nodeId = ctx.req.param('node')
    const { view, client, boxes } = await caseBoxesOf(ctx.req.param('id'))
    const box = boxes.find((x) => x.id === nodeId)
    if (!client || !box) throw new HttpError(409, 'Real test cases are kept for steps whose code is in the client folder. This step uses a library component, or its code is not built yet.')
    const row = view.nodes.filter((n: any) => n.nodeId === nodeId && (b.visit === undefined || n.visit === b.visit)).at(-1)
    if (!row) throw new HttpError(404, 'This step did not run in that run.')
    if (row.status !== 'ok') throw new HttpError(409, 'This step did not finish in that run, so there is no answer to keep. Save a case from a run where it worked.')
    const bundle = view.run.bundleId ? await c.p.services.deployments.get(TT(), view.run.bundleId) : undefined
    const raw = { ...((bundle?.ir.nodes[nodeId]?.config as Record<string, unknown>) ?? readClientIr(cdir(), client).nodes[nodeId]?.config ?? {}), ...(bundle?.tuning.nodeConfig[nodeId] ?? {}) }
    const config = Object.fromEntries(Object.entries(raw).filter(([k]) => !(HARNESS_SETTINGS as readonly string[]).includes(k)))
    const db = c.p.root.forTenant(TT())
    const key = c.p.engineDeps.executionKey
    const [nr] = await db.query('select input, private_input, output, private_output from node_runs where run_id = $1 and node_id = $2 and visit = $3', [view.run.id, nodeId, row.visit])
    const boxInput = nr ? workingValue([TT(), view.run.id, nodeId, String(row.visit), 'input'], nr.input, nr.private_input, key) : row.input
    const boxOutput = nr ? workingValue([TT(), view.run.id, nodeId, String(row.visit), 'output'], nr.output, nr.private_output, key) : row.output
    const rawEvents = await readEvents(db, view.run.id, { key })
    const calls: RecordedCall[] = []
    const needs = new Set<string>()
    for (const e of rawEvents as any[]) {
      const eNodeId = e.nodeId ?? e.node_id
      if (eNodeId !== nodeId || !e.type.startsWith('call.') || (e.data?.visit ?? row.visit) !== row.visit || e.data?.error) continue
      // only the try that worked: the calls of failed tries gave answers the box did not use
      if (e.data?.attempt !== undefined && e.data.attempt !== row.attempt) continue
      if (e.type === 'call.model' || e.type === 'call.tool') calls.push({ kind: e.type === 'call.model' ? 'model' : 'tool', name: e.data.name, output: e.data.output })
      else needs.add(e.type === 'call.http' ? `the web connection ${e.data.name}` : `the database connection ${e.data.name}`)
    }
    // the case file is part of the project: values that the run screen shows as markers go into it only after a yes
    if (!b.keepHiddenValues) {
      const [hidden] = await db.query(`select 1 from events where run_id = $1 and node_id = $2 and type in ('call.model', 'call.tool') and private_data is not null limit 1`, [view.run.id, nodeId])
      if (hidden || nr?.private_input || nr?.private_output) throw new HttpError(409, 'This run holds personal values that are hidden on screen. A test case keeps the real values in a file of the client folder, which is committed with the project, so whoever can read the repository can read them.', { hiddenValues: true })
    }
    const r = addRecordedCase(box.dir, nodeId, {
      name: b.name?.trim() || `run ${view.run.id.slice(-8)}${row.visit > 1 ? `, visit ${row.visit}` : ''}`,
      from: { run: view.run.id, visit: row.visit, at: row.finishedAt ?? undefined },
      ...(Object.keys(config).length ? { config } : {}),
      input: boxInput,
      expect: boxOutput,
      ...(b.ignore?.length ? { ignore: b.ignore } : {}),
      ...(calls.length ? { calls } : {}),
      ...(needs.size ? { needs: [...needs] } : {}),
    })
    const checks = await runComponentCases(join(box.dir, 'component.ts'), join(box.dir, 'tests', 'cases.yaml'), nodeId)
    return ctx.json({ ...r, client, file: `clients/${TT()}/${client}/components/${box.use}/tests/recorded.yaml`, checks }, r.added ? 201 : 200)
  })
  /** Runs one box's test cases (the generated ones and the real ones) against its code as it is now. */
  api.post('/clients/:name/boxes/:box/cases/run', async (ctx) => {
    const name = ctx.req.param('name')
    needClient(name)
    const node = readClientIr(cdir(), name).nodes[ctx.req.param('box')]
    if (!node) throw new HttpError(404, 'There is no step with that id in this workflow.')
    const dir = join(clientDir(name), 'components', ...node.use.split('/'))
    if (!existsSync(join(dir, 'component.ts'))) throw new HttpError(409, 'This step has no code in the client folder, so there is nothing to test. Build it first.')
    const checks = await runComponentCases(join(dir, 'component.ts'), join(dir, 'tests', 'cases.yaml'), ctx.req.param('box'))
    return ctx.json({ box: ctx.req.param('box'), real: readRecordedCases(dir).length, checks })
  })

  /** The prompts a whole run used, with the text of the versions it ran with (the Replay dialog starts from these). */
  api.get('/runs/:id/prompts', async (ctx) => {
    const rows = await c.p.root.forTenant(TT()).query(`select distinct pv.key, pv.version, pv.text from node_runs n cross join lateral jsonb_array_elements_text(coalesce(n.prompt_versions, '[]'::jsonb)) as vid join prompt_versions pv on pv.id = vid.value where n.run_id = $1 order by pv.key, pv.version`, [ctx.req.param('id')])
    return ctx.json(rows.map((r: any) => ({ key: r.key, version: r.version, text: r.text })))
  })
  api.get('/runs/:id/box/:node', async (ctx) => {
    const b = await boxOfRun(ctx.req.param('id'), ctx.req.param('node'))
    return ctx.json({ model: b.model, prompts: b.prompts, models: await stepModels() })
  })
  /**
   * Plays a finished run again with one box changed: another model, another prompt text, or both. It is the existing replay
   * (outside systems answered from the record, nothing written anywhere); only this box and the ones after it can differ.
   * A model other than a stand-in is really called, so it costs what that model costs.
   */
  api.post('/runs/:id/rerun-box', async (ctx) => {
    const b = await body(ctx, z.object({ nodeId: z.string(), model: modelSpecSchema.optional(), promptKey: z.string().optional(), promptText: z.string().max(60000).optional() }))
    const box = await boxOfRun(ctx.req.param('id'), b.nodeId)
    if (['queued', 'running'].includes(box.run.status)) throw new HttpError(409, 'That run is still going. Rerun it when it has finished.')
    if (!b.model && b.promptText === undefined) throw new HttpError(400, 'Choose another model or change the prompt. With neither, the rerun would give the same answer.')
    let promptTexts: Record<string, string> | undefined
    if (b.promptText !== undefined) {
      const key = b.promptKey ?? box.prompts[0]?.key
      if (!key || !box.prompts.some((p: any) => p.key === key)) throw new HttpError(400, 'This step did not use that prompt.')
      promptTexts = { [key]: b.promptText }
    }
    let bundleId = (box.run.bundle_id as string | null) ?? undefined
    if (b.model) {
      const known = await stepModels()
      for (const m of modelsInSpec(b.model)) {
        if (!known.includes(m)) throw new HttpError(400, `There is no model called ${m} in this workspace. Models are listed on the Models screen.`)
      }
      if (!bundleId) throw new HttpError(409, 'That run has no deployment recorded, so a model cannot be swapped.')
      const base = await c.p.services.deployments.get(TT(), bundleId)
      const nb = await c.p.services.deployments.retune(TT(), bundleId, { nodeConfig: { [b.nodeId]: { ...(base?.tuning.nodeConfig[b.nodeId] ?? {}), model: b.model } } }, ctx.get('actor'))
      bundleId = nb.id
    }
    try {
      const r = await c.p.engine.replay({ tenantId: TT(), sourceRunId: ctx.req.param('id'), ...(bundleId ? { bundleId } : {}), ...(promptTexts ? { promptTexts } : {}) })
      const summaryModel = b.model ? (typeof b.model === 'string' ? b.model : `${b.model.strategy}:${modelsInSpec(b.model)[0] ?? ''}`) : box.model
      return ctx.json({ ...r, from: b.nodeId, model: summaryModel, changedPrompt: promptTexts ? Object.keys(promptTexts)[0] : null })
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
  })

  /**
   * What a rerun from one box would cost, before anything is run. The boxes before it answer from the record and cost nothing;
   * this box and the ones after it are priced at the tokens they used in the source run, on the model each would use
   * (this box on the chosen model, the others as before). A stand-in model is free in reality; the estimate still shows its list price.
   */
  api.post('/runs/:id/rerun-box/estimate', async (ctx) => {
    const b = await body(ctx, z.object({ nodeId: z.string(), model: modelSpecSchema.optional() }))
    const db = c.p.root.forTenant(TT())
    const run = (await db.query('select id, bundle_id from runs where id = $1', [ctx.req.param('id')]))[0]
    if (!run) throw new HttpError(404, 'That run was not found.')
    const runWith = run.bundle_id ? (await c.p.services.deployments.get(TT(), run.bundle_id))?.tuning.runWith : undefined
    const nodes = await db.query('select node_id, visit, model, tokens_in, tokens_out, cost_usd from node_runs where run_id = $1 order by started_at nulls last, visit', [ctx.req.param('id')])
    const from = nodes.findIndex((n: any) => n.node_id === b.nodeId)
    if (from < 0) throw new HttpError(404, 'This step did not run in that run, so there is nothing to rerun from it.')
    const prices = await c.p.services.admin.models(TT())
    const price = (name: string | null | undefined) => prices.find((m: any) => m.name === name) as { inputPerMTok: number; outputPerMTok: number; provider: string } | undefined
    const primaryModel = b.model ? modelsInSpec(b.model)[0] : undefined
    if (b.model) {
      for (const m of modelsInSpec(b.model)) {
        if (!price(m) && !c.local?.names.includes(m)) throw new HttpError(400, `There is no model called ${m} in this workspace.`)
      }
    }
    const rows = nodes.slice(from).map((n: any) => {
      const named: string | null = n.node_id === b.nodeId && primaryModel ? primaryModel : n.model
      const model = named && runWith && isStandInModel(named) ? runWith : named
      const p = price(model)
      const usd = p ? (n.tokens_in * p.inputPerMTok + n.tokens_out * p.outputPerMTok) / 1_000_000 : 0
      return { nodeId: n.node_id as string, model, tokensIn: n.tokens_in as number, tokensOut: n.tokens_out as number, usd, beforeUsd: n.cost_usd as number }
    })
    // a stand-in is answered by what the deployment runs with: a plan costs nothing, but it is a real answer
    const real = [...(b.model ? modelsInSpec(b.model) : []), ...rows.map((r) => r.model)].some((m) => !!m && (!isStandInModel(m) ? price(m)?.provider !== 'fake' : !!runWith))
    const label = b.model ? (typeof b.model === 'string' ? b.model : `${b.model.strategy} (${modelsInSpec(b.model).join(', ')})`) : (nodes[from].model ?? null)
    return ctx.json({
      from: b.nodeId, model: label, boxes: rows, skipped: from,
      estimateUsd: rows.reduce((a: number, r: any) => a + r.usd, 0), beforeUsd: rows.reduce((a: number, r: any) => a + r.beforeUsd, 0), real, runWith: runWith ?? null,
      note: rows.every((r: any) => r.tokensIn + r.tokensOut === 0) ? 'These steps recorded no tokens, so there is nothing to price. A step that calls no model costs nothing.' : null,
    })
  })

  // ---- Graphs for the canvas ----
  api.get('/workflows/:name/graph', async (ctx) => {
    const name = ctx.req.param('name')
    const labels = await c.p.services.deployments.labels(TT(), name)
    const bundleId = ctx.req.query('bundle')
    const pick = labels[ctx.req.query('label') ?? 'live'] ?? labels.draft ?? Object.values(labels)[0]
    if (!pick && !bundleId) throw new HttpError(404, `Workflow ${name} was not found.`)
    const b = await c.p.services.deployments.get(TT(), bundleId ?? pick.bundleId)
    if (!b) throw new HttpError(404, 'That deployment was not found.')
    const own = await c.p.componentsOf(TT(), b)
    const ck = checkWorkflow(b.ir, own)
    return ctx.json({ name, bundleId: b.id, graph: irToGraph(b.ir, own), ir: b.ir, check: ck })
  })

  /** The client folder that holds a component: `client` when it is given, else the first one of the workspace. */
  const holderOf = (name: string, client?: string) =>
    (client !== undefined ? [clientSlug(client)].filter(Boolean) : existsSync(cdir()) ? readdirSync(cdir()) : []).find((cl) => existsSync(join(cdir(), cl, 'components', name, 'component.ts')))
  /** Source of a component, for the Code tab. The platform's own come from the library or a blueprint, a client's from its folder. */
  api.get('/components/source', (ctx) => {
    const name = ctx.req.query('name') ?? ''
    if (!STEP_NAME.test(name)) throw new HttpError(400, 'That is not a component name.')
    const step = platformStep(c, name)
    if (step) return ctx.json({ name, origin: step.origin, blueprint: step.blueprint?.title, editable: false, file: step.shown, content: readFileSync(step.file, 'utf8') })
    const cl = holderOf(name, ctx.req.query('client'))
    if (cl) return ctx.json({ name, origin: 'client', client: cl, editable: true, file: `clients/${TT()}/${cl}/components/${name}/component.ts`, content: readFileSync(join(cdir(), cl, 'components', name, 'component.ts'), 'utf8') })
    throw new HttpError(404, 'There is no code for this component yet. It still needs to be built.')
  })

  // ---- Connections with secrets ----
  // The work is the control API's (`/v1/connections/:name/setup` and `/secret`); these are the names this screen calls.
  api.get('/vault', async (ctx) => {
    const names = await c.vault.names()
    return ctx.json({ ok: !c.vault.error, error: c.vault.error ?? null, stored: names.length, where: 'an encrypted file in the data folder of this machine, outside git', key: c.env.JIFFY_VAULT_KEY ? 'a passphrase from JIFFY_VAULT_KEY' : 'a key file next to it (vault.key)' })
  })
  api.put('/connections/:name', async (ctx) => ctx.json(await saveConnection(c.p, TT(), ctx.req.param('name'), await ctx.req.json().catch(() => ({})))))
  api.put('/connections/:name/secret', async (ctx) => ctx.json(await replaceConnectionSecret(c.p, TT(), ctx.req.param('name'), await ctx.req.json().catch(() => ({})))))
  api.delete('/connections/:name/secret', async (ctx) => ctx.json(await removeConnectionSecret(c.p, TT(), ctx.req.param('name'), ctx.req.query('env'))))

  /**
   * Save from the Code tab. Only a client's own component can be edited here: library code is shared by every client and
   * changes through a pull request. The file is written in the client folder, then type-checked and tested in a copy.
   */
  api.put('/components/source', async (ctx) => {
    const b = await body(ctx, z.object({ name: z.string(), content: z.string(), client: z.string().optional() }))
    if (!STEP_NAME.test(b.name)) throw new HttpError(400, 'That is not a component name.')
    if (platformStep(c, b.name)) throw new HttpError(403, 'This is a library component, shared by every client. Change it in the repository with a pull request. To change it for one client only, build a new component for that client.')
    const owner = holderOf(b.name, b.client)
    if (!owner) throw new HttpError(404, 'There is no code for this component in a client folder of this workspace.')
    let saved
    try {
      saved = await scope().builds.saveCode(owner, b.name, b.content)
    } catch (e) {
      throw new HttpError(400, (e as Error).message)
    }
    // checks and the next deploy see the new code at once; a deployment keeps the code it was made with
    const load = await loadOwn(owner)
    return ctx.json({ ...saved, file: `clients/${TT()}/${owner}/components/${b.name}/component.ts`, saved: true, client: owner, load, check: checkClient(cdir(), owner, componentsOf(owner)) })
  })

  api.get('/about', async (ctx) => {
    const fl = await firstLoginPending(c)
    return ctx.json({ name: 'Code Hands AI', firstLoginPending: fl.pending && fl.email === ctx.get('caller').user?.email, tenant: TT(), workspace: (await c.p.accounts.workspace(TT()))?.name ?? TT(), demo: TT() === c.tenant, boxIsolation: c.boxIsolation, clientsDir: `clients/${TT()}`, desktop: c.projects.enabled, licence: !!c.licence, project: c.projects.current ? { name: c.projects.current.name, root: c.projects.current.root } : null })
  })

  /** Pro: the client report, as one file to send or print. */
  api.get('/report', async (ctx) => {
    if (!c.licence) throw new HttpError(404, 'This version has no client report.')
    const name = z.string().trim().min(1).max(100)
    const q = z.object({ days: z.enum(['7', '30', '90']), brand: name, client: name, customer: z.string().trim().min(1).max(200).optional(), costs: z.enum(['true', 'false']) }).parse(ctx.req.query())
    await c.licence.requirePro('The client report')
    const html = await clientReport(c.p.root, TT(), { days: Number(q.days), brand: q.brand, client: q.client, customer: q.customer, showCosts: q.costs === 'true' })
    // a file to save: it must never open as a page of the console
    return ctx.body(html, 200, { 'content-type': 'text/html; charset=utf-8', 'content-disposition': 'attachment; filename="report.html"', 'x-content-type-options': 'nosniff' })
  })
  api.route('/projects', projectRoutes(c))
  api.route('/database', databaseRoutes(c))
  api.route('/licence', licenceRoutes(c))
  return api
}
