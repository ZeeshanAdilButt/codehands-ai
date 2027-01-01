import { errorMessage, executionKey } from '@ap/ports'
import { BadRequestError, ComponentRegistry, parseWorkflowYaml, type BundleCode, type ComponentDef } from '@ap/core'
import type { CodeLoader } from '@ap/builder'
import {
  applyConnectorMigrations, applyExtraMigrations, connectMcp, connectMcpSources, connectorDrivers, createGmailHttp, createGmailMcpTools,
  createJiffyMcpServer, DbCursorStore, GmailClient, GmailMailbox, inMemoryMcpTransport,
  type FetchFn, type McpVaultSourceConfig,
} from '@ap/connectors'
import { ReaderChain, DocumentStore, KnowledgeStore, type Embedder, applyDocumentMigrations, createDocumentTools, type DocumentReader } from '@ap/documents'
import type { Clock, Database, DatabaseRoot, Documents, Http, Logger, Mailbox, Mailer, ModelProvider, Tool, Sealer, Vault } from '@ap/ports'
import {
  AnthropicProvider, createSealer, EnvVault, mailerFromEnv, FakeProvider, FetchHttp, LocalFolderDocuments, MemoryDocuments, ModelGateway, PgQueue,
  createLogger, createPgDatabase, createPgliteDatabase, migrate, type FakeHandler,
} from '@ap/adapters'
import { RunEngine, analyzeWorkflow, validateTuning, type EngineDeps } from '@ap/runtime'
import {
  AdminService, BudgetService, ConnectionService, CustomerService, DeploymentService, IngressService, McpService, MemoryService, MonitoringService, PolicyService,
  PromptService, RetentionService, RunsService, WaitsService, RecoveryService, HousekeepingService, positiveInt, startJob, wakeUp, TestService, Worker, type BundleLabel, type BundleRecord, type BundleValidator, type Drivers,
  AccountService, ApiKeyService, AssistantService, ASSISTANT_MIGRATIONS, KEY_MIGRATIONS, ClientTableService, ClientViewService, HeartbeatService, OAuthService, ReviewAnswers, ReviewNoticeService, type FetchLike, type McpConnector, type ScryptCost,
} from '@ap/services'
import { createQuality, migrateQuality, type Mailer as AlertMailer } from '@ap/quality'
import { createRegistry, tools as libraryTools, orderIntakeModel } from '@ap/components'
import { assistantPrompts, AssistantSettingsSchema } from '@ap/components'
import { answerLinks, slackSender } from './human-routes.ts'
import { NewerDatabaseError, schemaState } from './schema.ts'
import { ACCEPT_NEW_KEY, checkExecutionKey, keyFromFile } from './execution-key.ts'
import { DeployedComponents } from './deployed-components.ts'
import { embedderFrom } from './embeddings.ts'
import { chatApis, type ChatApiId, type SavedChatKey } from './chat-apis.ts'
import { meteredModel } from './metered-model.ts'

export interface PlatformOptions {
  /** Real Postgres. Without it, embedded PGlite is used (in memory, or in `dataDir`). */
  databaseUrl?: string
  /** Where the key for hidden run values is kept (made on first use) when `AP_EXECUTION_KEY` is not set. For one process on one computer: a server with several needs the variable. */
  executionKeyFile?: string
  dataDir?: string
  /**
   * Use this database instead of opening one. The caller owns it: `close()` leaves it open. A second platform on the
   * same database knows nothing the first one knew in memory, which is what a restarted worker looks like.
   */
  database?: DatabaseRoot
  /** Apply migrations on start (default). Production processes turn this off and let the migrate command do it once. */
  autoMigrate?: boolean
  /** How the code stored in deployments is loaded. Default: each box in a process of its own. Only the console, started with AP_BOX_ISOLATION=off, says otherwise. */
  codeLoader?: CodeLoader
  /** Folder for stored files. Without it, files stay in memory. */
  documentsDir?: string
  env?: Record<string, string | undefined>
  /** Plays every model whose name starts with `fake`. Defaults to the order-intake demo model. */
  fakeModel?: FakeHandler
  extraProviders?: ModelProvider[]
  /** The Anthropic key saved in AI settings, used by runs when the vault has no ANTHROPIC_API_KEY. */
  savedAnthropicKey?: () => Promise<string | undefined>
  /** What new deployments of a workspace run with where a step names only a stand-in. Only the console on the owner's own computer passes it. */
  runWith?: (tenantId: string) => string | undefined
  savedChatKey?: (id: ChatApiId) => Promise<SavedChatKey | undefined>
  modelFetch?: typeof fetch
  /** A complete registry. Most callers want `components` instead, which adds to the library. */
  registry?: ComponentRegistry
  /** Components added to the built-in library (a client repo's own boxes). */
  components?: ComponentDef[]
  /** Tools added to the built-in ones. */
  tools?: Tool[]
  /** Connection kinds added to the built-in ones (`postgres`, `pglite`, `fetch`, `fake`). */
  drivers?: { database?: Drivers['database']; http?: Drivers['http'] }
  vault?: Vault
  /** `workerId` names this process in the queue's `locked_by` and in its heartbeat. */
  worker?: { retryInMs?: number; workerId?: string }
  /** Accounts: outgoing mail (default: SMTP_URL from the environment, else none), the console address for links, scrypt cost, clock. */
  mailer?: Mailer
  consoleUrl?: string
  publicUrl?: string
  accountCost?: ScryptCost
  /** Seals two-step sign-in secrets. Default: the key in AP_ACCOUNT_KEY, else two-step sign-in cannot be turned on. */
  sealer?: Sealer
  clock?: Clock
  /** Only tests: a stand-in for the outside calls OAuth makes. */
  oauthFetch?: FetchLike
  /** Sends alert emails. Without one, alerts use the account mailer when it is configured, else mail stays in memory. */
  alertMailer?: AlertMailer
  /** Webhook calls for alerts. Defaults to real fetch, so tests pass a fake. */
  alertHttp?: Http
  /** Time for schedules, alerts and cost periods. Tests pass a fixed clock. */
  qualityClock?: Clock
  /** The network for connectors (Gmail, HubSpot, REST...). Tests pass a fake; default is global fetch. */
  connectorFetch?: FetchFn
  /** Document reader. Default: Docling when DOCLING_PYTHON is set, else the pure JavaScript reader. */
  reader?: DocumentReader
  /** Makes the vectors for search by meaning. Default: the OpenAI or compatible server of AI settings. */
  embedder?: Embedder
  /** Extra tools, for example from MCP servers. */
  extraTools?: Tool[]
  /** External MCP server sources (e.g. Email, Slack) connected on startup with Vault secret resolution. */
  mcpSources?: McpVaultSourceConfig[]
  /** Custom per-tenant MCP connector (defaults to `connectMcp` over stdio/http). */
  mcpConnector?: McpConnector
  /** Custom mailbox factory for background email polling (defaults to Gmail OAuth Vault credentials). */
  mailboxFactory?: (tenantId: string, source: { name: string; settings: Record<string, any> }) => Promise<Mailbox | undefined>
  /** Server logs. Default: one JSON line per event on stderr. Tests pass their own. */
  log?: Logger
  /** Retries of a model on a busy-provider error, with exponential backoff, before its fallback. Off unless set. */
  modelRetries?: { retries: number; backoffMs: number }
}

/** Every migration of every package, in one call: core and accounts, quality, connectors, documents. The migrate command, restore and tests use this too. */
export async function migrateAll(root: DatabaseRoot): Promise<number[]> {
  // before anything is applied: a newer version may have changed what these lists stand on
  const { breaking } = await schemaState(root)
  if (breaking.length) throw new NewerDatabaseError(breaking[0]!)
  const done = await migrate(root)
  await migrateQuality(root)
  done.push(...(await applyConnectorMigrations(root)), ...(await applyDocumentMigrations(root)))
  done.push(...(await applyExtraMigrations(root, [...ASSISTANT_MIGRATIONS, ...KEY_MIGRATIONS])))
  return done
}

export type Platform = Awaited<ReturnType<typeof createPlatform>>

/** Wires every layer together. The one place that knows about all of them. */
export async function createPlatform(o: PlatformOptions = {}) {
  const env = o.env ?? process.env
  const log = o.log ?? createLogger()
  const root: DatabaseRoot = o.database ?? (o.databaseUrl ?? env.DATABASE_URL ? createPgDatabase((o.databaseUrl ?? env.DATABASE_URL)!) : await createPgliteDatabase({ dataDir: o.dataDir }))
  if (o.autoMigrate !== false) await migrateAll(root)
  // The embedded database and its key must survive separate desktop sessions.
  let configuredKey = env.AP_EXECUTION_KEY ?? process.env.AP_EXECUTION_KEY
  const keyFile = o.executionKeyFile ?? (o.databaseUrl || env.DATABASE_URL ? undefined : o.dataDir && o.dataDir + '.execution-key')
  if (!configuredKey && !keyFile && (o.databaseUrl || env.DATABASE_URL)) {
    throw new Error('Set AP_EXECUTION_KEY to the same 64 hexadecimal characters on the API and every PostgreSQL worker')
  }
  const acceptNewKey = env[ACCEPT_NEW_KEY] === '1'
  const keyFrom = configuredKey ? 'AP_EXECUTION_KEY' : keyFile
  let key: Buffer
  let checkKey: () => Promise<void>
  try {
    if (!configuredKey && keyFile) configuredKey = await keyFromFile(root, keyFile, acceptNewKey)
    key = executionKey(configuredKey)
    // a key nobody set lasts as long as this process, as the in-memory database it goes with
    checkKey = async () => void (configuredKey && (await checkExecutionKey(root, key, acceptNewKey, keyFrom)))
    // a process that does not migrate calls this once the migrations are there
    if (o.autoMigrate !== false) await checkKey()
  } catch (e) {
    if (!o.database) await root.close()
    throw e
  }
  const documents: Documents = o.documentsDir ? new LocalFolderDocuments(o.documentsDir) : new MemoryDocuments()
  const vault = o.vault ?? new EnvVault(env)

  const admin = new AdminService(root)
  const memory = new MemoryService(root)
  const prompts = new PromptService(root, memory)
  const customers = new CustomerService(root)
  const budgets = new BudgetService(root)
  const policy = new PolicyService(root)
  const monitoring = new MonitoringService(root)
  const registry = o.registry ?? createRegistry(o.components)
  const deployed = new DeployedComponents(registry, env, o.codeLoader)
  const validateBundle: BundleValidator = async (b, label) => {
    // an older deployment without its code is still shown and retuned as a draft, but kept off the other labels
    const again = deployed.missingCode(b.tenantId, b)
    const own = again ? registry.scoped(b.tenantId) : await deployed.for(b.tenantId, b).catch((e) => { throw new BadRequestError((e as Error).message) })
    const a = analyzeWorkflow(b.ir, own)
    const errors = [...validateTuning(b.ir, own, b.tuning.nodeConfig), ...a.errors]
    if (label !== 'draft') for (const m of a.missing) errors.push(`box "${m.nodeId}": component "${m.use}" does not exist`)
    if (again && label !== 'draft') errors.push(again)
    if (errors.length) throw new BadRequestError(`the bundle cannot be used as ${label}: ${errors.join('; ')}`, errors)
  }
  const deployments = new DeploymentService(root, prompts, validateBundle, o.runWith)
  const retention = new RetentionService(root, documents)
  const clientTables = new ClientTableService(root)

  // connections: adapters are chosen by kind, instances are registered by name (demo ERP, tests)
  const dbInstances = new Map<string, Database>()
  const httpInstances = new Map<string, Http>()
  // stand-ins live in this process and their connections in the database: after a restart the first use asks for them again
  let missingStandIn: ((instance: string) => Promise<void>) | undefined
  const standIn = async <T>(of: Map<string, T>, instance: string): Promise<T | undefined> => {
    if (!of.has(instance)) await missingStandIn?.(instance)
    return of.get(instance)
  }
  const drivers: Drivers = {
    database: {
      postgres: async ({ secret }) => {
        if (!secret) throw new Error('postgres connection needs a secret (a connection string in the vault)')
        return createPgDatabase(secret)
      },
      pglite: async ({ settings }) => {
        const d = await standIn(dbInstances, settings.instance)
        if (!d) throw new Error(`no embedded database registered as "${settings.instance}"`)
        return d
      },
    },
    http: {
      fetch: async ({ settings, secret }) => new FetchHttp({ baseUrl: settings.baseUrl, headers: secret ? { authorization: `Bearer ${secret}` } : {} }),
      fake: async ({ settings }) => {
        const h = await standIn(httpInstances, settings.instance)
        if (!h) throw new Error(`no fake http system registered as "${settings.instance}"`)
        return h
      },
    },
  }
  // connector drivers by kind: rest, gmail, smtp, hubspot, odoo, business-central, mysql, mssql, sql-postgres
  const extra = connectorDrivers({ fetch: o.connectorFetch })
  for (const [k, v] of Object.entries(extra.database)) drivers.database[k] ??= v
  for (const [k, v] of Object.entries(extra.http)) drivers.http[k] ??= v
  // kinds a caller adds win over the built-in ones
  drivers.database = { ...drivers.database, ...(o.drivers?.database ?? {}) }
  drivers.http = { ...drivers.http, ...(o.drivers?.http ?? {}) }
  const connections = new ConnectionService(root, vault, drivers)

  // models: the fake provider always; real providers only when a key is in the vault (never called in tests)
  const fake = new FakeProvider(o.fakeModel ?? orderIntakeModel)
  const providers: ModelProvider[] = [fake, ...(o.extraProviders ?? [])]
  providers.push(new AnthropicProvider({ apiKey: async () => (await vault.get('ANTHROPIC_API_KEY')) ?? (await o.savedAnthropicKey?.()) }))
  const chatProviders = chatApis(env, vault, o)
  providers.push(...chatProviders)
  const model = new ModelGateway(providers, (name, tenantId) => (tenantId ? admin.modelInfo(tenantId, name) : Promise.resolve(undefined)), o.modelRetries ?? {})

  // documents: convert-to-text now reads PDF, Word, Excel (and scans with Docling) and keeps the pages
  const reader = o.reader ?? ReaderChain.fromEnv(env)
  const documentStore = new DocumentStore({ root, documents, reader })
  const knowledge = new KnowledgeStore({ root, documents, reader, embedder: o.embedder ?? embedderFrom(chatProviders, o.modelFetch), model: (tenantId) => meteredModel(model, budgets, tenantId) })
  const mcp = o.mcpSources?.length ? await connectMcpSources(o.mcpSources, vault) : undefined
  const ALLOWED_STDIO_ENV = new Set(['SLACK_BOT_TOKEN', 'SLACK_TEAM_ID'])
  const mcpConnector: McpConnector =
    o.mcpConnector ??
    (async (src, secret) => {
      const allow = src.allowTools.length ? src.allowTools : undefined
      if (src.kind === 'gmail' && secret) {
        const server = createJiffyMcpServer({
          tools: createGmailMcpTools({
            secret,
            vault,
            secretRef: src.secretRef ?? undefined,
            clientId: env.AP_GOOGLE_CLIENT_ID,
            clientSecret: env.AP_GOOGLE_CLIENT_SECRET,
            deps: o.connectorFetch ? { fetch: o.connectorFetch } : undefined,
          }),
          documents,
          scope: { tenantId: src.tenantId, workflow: 'mcp', nodeId: src.name },
        })
        const transport = await inMemoryMcpTransport(server)
        return connectMcp({ name: src.name, allow, transport })
      }
      if (src.transportType === 'http') {
        return connectMcp({
          name: src.name,
          allow,
          server: { type: 'http', url: src.url!, ...(secret ? { headers: { authorization: `Bearer ${secret}` } } : {}) },
        })
      }
      const stdioEnv: Record<string, string> = {}
      if (secret) {
        let parsed: Record<string, unknown> | undefined
        try {
          const j = JSON.parse(secret)
          if (j && typeof j === 'object' && !Array.isArray(j)) parsed = j as Record<string, unknown>
        } catch {
          // plain token string
        }
        if (parsed) {
          if (typeof parsed.botToken === 'string') stdioEnv.SLACK_BOT_TOKEN = parsed.botToken
          if (typeof parsed.teamId === 'string') stdioEnv.SLACK_TEAM_ID = parsed.teamId
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string' && ALLOWED_STDIO_ENV.has(k)) stdioEnv[k] = v
          }
        } else if (src.name === 'slack') {
          stdioEnv.SLACK_BOT_TOKEN = secret
          if (env.SLACK_TEAM_ID) stdioEnv.SLACK_TEAM_ID = env.SLACK_TEAM_ID
        } else {
          stdioEnv.MCP_SECRET = secret
        }
      }
      return connectMcp({
        name: src.name,
        allow,
        server: { type: 'stdio', command: src.command!, args: src.args, ...(Object.keys(stdioEnv).length ? { env: stdioEnv } : {}) },
      })
    })
  const mcpService = new McpService(root, vault, mcpConnector)
  const toolMap = new Map<string, Tool>(libraryTools.map((t) => [t.name, t]))
  for (const t of [...createDocumentTools(documentStore), ...(o.tools ?? []), ...(o.extraTools ?? []), ...(mcp?.tools ?? [])]) toolMap.set(t.name, t)
  const engineDeps: EngineDeps = {
    executionKey: key, clock: o.clock,
    root, registry, prompts, model, documents, tools: toolMap, connections, budgets, policy,
    tenantTools: (tenantId, name) => mcpService.resolveTool(tenantId, name),
    // what tools may use besides files: one line per capability (see ToolServices in ports)
    toolServices: { memory: (scope) => memory.reader(scope), tables: (scope) => clientTables.rows(scope.tenantId, scope.environment === 'live' ? 'live' : 'staging'), knowledge: (scope) => knowledge.reader(scope) },
    bundles: deployments,
    // the queue is made below, after the engine it reports to
    jobs: { start: (tenantId, runId) => queue.enqueue(startJob(tenantId, runId)), wake: (tenantId, runId, waitId) => queue.enqueue(wakeUp(tenantId, runId, waitId)) },
    componentsFor: (tenantId, bundle) => deployed.for(tenantId, bundle),
    listeners: (db: Database) => [
      monitoring.listener(db),
      // the two things a person on call looks for; everything else about a run is in its events
      async (e) => {
        if (e.type === 'run.failed') log.error('run failed', { workspace: e.tenantId, run: e.runId, code: e.data.code, error: e.data.error })
        if (e.type === 'node.retry_scheduled') log.warn('box will try again later', { workspace: e.tenantId, run: e.runId, box: e.nodeId, error: e.data.error })
      },
    ],
    onListenerError: (error, e) => log.warn('event listener failed', { workspace: e.tenantId, run: e.runId, type: e.type, error }),
  }
  const engine = new RunEngine(engineDeps)

  const queue = new PgQueue(root, {
    // with the worker's waits between tries, about ten minutes of trouble are sat out
    maxAttempts: 5,
    maxPerTenant: positiveInt(env.AP_WORKER_MAX_PER_WORKSPACE, 4),
    onGiveUp: async (m) => {
      const runId = (m.payload as { runId?: string }).runId
      if (runId) await engine.markFailed(m.tenantId, runId, 'worker lost: the attempts for this run are used up')
    },
    onGiveUpError: (m, error) => log.error('a run whose worker was lost could not be marked failed', { workspace: m.tenantId, error }),
  })
  const runs = new RunsService(root, queue, key)
  const waits = new WaitsService(root, queue, o.clock)
  const recovery = new RecoveryService(root, queue, engine, runs, key)
  const housekeeping = new HousekeepingService(root)
  // the judges are part of `quality`, made further down; they are only reached while a set with a judge rule is used
  const tests = new TestService(root, engine, {
    list: (tenantId, workflow) => quality.judges.list(tenantId, workflow),
    grade: (tenantId, judgeId, runId) => quality.judges.grade(tenantId, judgeId, runId),
  }, key)
  const ingress = new IngressService(root, engine, queue, documents, customers, key)
  const mailer = o.mailer ?? mailerFromEnv(env)
  const publicUrl = o.publicUrl ?? env.AP_PUBLIC_URL ?? 'http://localhost:8787'
  // `AP_CONSOLE_URL=` left blank in .env means "not set"
  const consoleUrl = o.consoleUrl ?? (env.AP_CONSOLE_URL || publicUrl)
  const accounts = new AccountService(root, { mailer, consoleUrl, cost: o.accountCost, clock: o.clock, log, sealer: o.sealer ?? createSealer({ passphrase: env.AP_ACCOUNT_KEY }), guest: env.AP_GUEST_LOGIN === '1' })
  const oauth = new OAuthService(root, accounts, {
    publicUrl, clock: o.clock, fetch: o.oauthFetch,
    providers: {
      github: { clientId: env.AP_GITHUB_CLIENT_ID ?? '', clientSecret: env.AP_GITHUB_CLIENT_SECRET ?? '' },
      google: { clientId: env.AP_GOOGLE_CLIENT_ID ?? '', clientSecret: env.AP_GOOGLE_CLIENT_SECRET ?? '' },
    },
  })
  const clientView = new ClientViewService(root, o.clock, env.AP_SUPPORT_CONTACT?.trim() || null, key)
  // alerts send through the account mailer (one message per address); without one, an email alert is reported as not sent
  const alertMailer: AlertMailer = o.alertMailer ?? {
    send: async (m) => {
      if (!mailer.configured) throw new Error('no mail server is set up (SMTP_URL)')
      for (const to of m.to) await mailer.send({ to, subject: m.subject, text: m.body })
    },
  }
  const outHttp = o.alertHttp ?? new FetchHttp()
  // telling reviewers that a run waits, by the same mail server and a Slack incoming webhook kept in the vault
  const now = o.clock ? () => o.clock!.now() : undefined
  const answers = new ReviewAnswers(root, runs, accounts, key)
  const links = answerLinks({ secret: env.AP_LINK_SECRET, publicUrl, mailConfigured: mailer.configured, answers, now })
  const reviewNotices = new ReviewNoticeService(root, { executionKey: key, mailer, vault, http: outHttp, consoleUrl, now, links, slack: slackSender({ publicUrl, fetch: o.connectorFetch }) })
  const quality = createQuality({ executionKey: key, root, model, replayer: engine, prompts, deployments, memory, starter: ingress, http: outHttp, mailer: alertMailer, clock: o.qualityClock, slackWebhook: (tenantId) => reviewNotices.slackUrl(tenantId), vault })
  // addresses an earlier version kept in plain text on alert rules go to the vault (nothing to do before `migrate` made the table)
  for (const { id } of await root.query<{ id: string }>(`select distinct tenant_id as id from alert_rules where channels::text like '%"url"%'`).catch(() => [])) {
    await quality.alerts.hideStoredWebhooks(id).catch((error) => log.error('a Slack address on an alert rule is still stored in plain text', { workspace: id, error }))
  }
  const worker = new Worker(queue, engine, { executionKey: key, retryInMs: o.worker?.retryInMs, workerId: o.worker?.workerId, drainMs: positiveInt(env.AP_WORKER_DRAIN_MS, 20_000), log })
  const heartbeats = new HeartbeatService(root)

  // ---- assistants: begin (this block belongs to the assistants lane) ----
  const assistants = new AssistantService({
    root, deployments, prompts, starter: ingress,
    settings: (value) => AssistantSettingsSchema.parse(value),
    promptTexts: assistantPrompts,
    // the service does not know the documents package: this is all it learns of a collection, to refuse a list that cannot work
    collection: async (tenantId, name) => {
      const c = await knowledge.ownership(tenantId, name).catch((e) => {
        if ((e as { kind?: string })?.kind === 'not_found') return undefined
        throw e
      })
      return c && { customer: c.customer, workflows: c.access.workflows }
    },
    // with the embedded database the worker is this process, so a message that waits for its answer runs one pass of
    // it; with DATABASE_URL set the worker process does the work and the message only waits
    kick: o.databaseUrl ?? env.DATABASE_URL ? undefined : () => worker.safeTick(),
    waitMs: positiveInt(env.AP_ASSISTANT_WAIT_MS, 60_000),
  })
  // ---- assistants: end ----

  // ---- api keys: begin (this block belongs to the keys lane) ----
  const apiKeys = new ApiKeyService({ root, clock: o.clock })
  // ---- api keys: end ----

  const defaultMailboxFactory = async (tenantId: string, src: { name: string; settings: Record<string, any> }): Promise<Mailbox | undefined> => {
    const secretRef = `mcp:${tenantId}:email`
    const secret = await vault.get(secretRef)
    if (!secret) return undefined
    const http = createGmailHttp({
      secret,
      vault,
      secretRef,
      clientId: env.AP_GOOGLE_CLIENT_ID,
      clientSecret: env.AP_GOOGLE_CLIENT_SECRET,
      deps: o.connectorFetch ? { fetch: o.connectorFetch } : undefined,
    })
    return new GmailMailbox(new GmailClient(http), {
      cursor: new DbCursorStore(root.forTenant(tenantId), tenantId),
      cursorKey: `gmail:${src.name}`,
      ...(src.settings?.labelId ? { labelId: String(src.settings.labelId) } : {}),
    })
  }
  const mailboxFactory = o.mailboxFactory ?? defaultMailboxFactory
  const mailboxFailed = (workspace: string, source: string, error: unknown) => log.error('mailbox poll failed', { workspace: workspace === '*' ? undefined : workspace, source: source === '*' ? undefined : source, error: errorMessage(error) })
  const mailStuck = (workspace: string, source: string, stuck: { messageId: string; error: string }[]) => quality.alerts.raise(workspace, {
    type: 'mail_intake', key: `${source}:${stuck[0].messageId}`,
    message: `${stuck.length === 1 ? 'An email' : `${stuck.length} emails`} for "${source}" could not be taken in, so no run was started for ${stuck.length === 1 ? 'it' : 'them'}: ${stuck.slice(0, 3).map((m) => m.messageId).join(', ')} (${errorMessage(stuck[0].error)}). Other mail goes on, and ${stuck.length === 1 ? 'this one is' : 'these are'} tried again at every poll.`,
    detail: { source, messages: stuck.map((m) => ({ ...m, error: errorMessage(m.error) })) },
  })
  const pollMailboxes = () => ingress.pollEnabledEmails(mailboxFactory, mailboxFailed, mailStuck)
  const startMailboxPolling = (intervalMs = 60_000, onPass?: () => unknown) => ingress.loop(mailboxFactory, intervalMs, mailboxFailed, mailStuck, onPass)

  return {
    root, registry, engine, engineDeps, queue, worker, documents, vault, fake, chatProviders, accounts, oauth, mailer, consoleUrl, publicUrl, quality, documentStore, knowledge, tools: toolMap,
    assistants,
    apiKeys,
    checkExecutionKey: checkKey,
    /** Whether this program can use Claude Code or Codex of the computer it runs on for runs. */
    runsLocal: (name: string) => providers.some((x) => x.supports(name)),
    /** The boxes one deployment uses, to draw or price it on a screen. */
    componentsOf: (tenantId: string, bundle: BundleRecord) => deployed.show(tenantId, bundle),
    /** Whether code can be put together from its own files and the platform alone. Runs nothing of it. */
    checkCode: (code: BundleCode) => deployed.check(code),
    /** Client folders were loaded into `registry` and stay as they are: older deployments, stored without their code, may run from them. */
    useMountedFolders: () => deployed.useMountedFolders(),
    pollMailboxes, startMailboxPolling, reviewNotices, answers, links, connectorFetch: o.connectorFetch, now, heartbeats, outHttp, log,
    /**
     * Parses a workflow file, stores it as a bundle (checked against the library) and points a label at it.
     * The one call every seed, CLI and test uses to put a workflow in place.
     */
    deployWorkflow: async (tenantId: string, yaml: string, d: { label?: BundleLabel; by?: string; codeRef?: string; code?: BundleCode } = {}) => {
      const ir = parseWorkflowYaml(yaml)
      const bundle = await deployments.createBundle(tenantId, { workflow: ir.workflow, ir, codeRef: d.codeRef ?? 'local', code: d.code, by: d.by })
      await deployments.promote(tenantId, ir.workflow, bundle.id, d.label ?? 'live', { by: d.by })
      return bundle
    },
    registerDatabase: (name: string, db: Database) => void dbInstances.set(name, db),
    registerHttp: (name: string, h: Http) => void httpInstances.set(name, h),
    /** Called when a connection points at a stand-in this process does not have; it may register it. */
    onMissingStandIn: (f: (instance: string) => Promise<void>) => void (missingStandIn = f),
    services: { clientTables, clientView, admin, retention,memory, prompts, customers, budgets, policy, monitoring, deployments, connections, runs, waits, recovery, housekeeping, tests, ingress, mcp: mcpService },
    close: async () => {
      await mcpService.close()
      await mcp?.close()
      await connections.close()
      deployed.close()
      if (!o.database) await root.close()
    },
  }
}
