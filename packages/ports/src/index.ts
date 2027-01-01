import type { ModelCapability, ModelPolicy, PlatformEvent } from '@ap/core'

export * from './documents.ts'

/** What a log line says besides what happened. `error` is turned into its message; the error object is never written. */
export interface LogFields {
  workspace?: string
  run?: string
  error?: unknown
  [name: string]: unknown
}
/** Server logs: one line per event. Never pass a password, a token or a request body. */
export interface Logger {
  info(event: string, fields?: LogFields): void
  warn(event: string, fields?: LogFields): void
  error(event: string, fields?: LogFields): void
}

/** SQL access. Always bound to a tenant unless it is the root handle. */
export interface Database {
  query<T = Record<string, any>>(sql: string, params?: unknown[]): Promise<T[]>
  exec(sql: string): Promise<void>
  transaction<T>(fn: (tx: Database) => Promise<T>): Promise<T>
  /** Set when it refuses writes by itself, in the way its kind of database allows, so nobody has to open a read-only transaction around it. */
  readonly readOnly?: boolean
}

export interface DatabaseRoot extends Database {
  /** A handle where Postgres row-level security only lets this tenant's rows through. */
  forTenant(tenantId: string): Database
  close(): Promise<void>
  /** The connection pool right now, where there is one. */
  stats?(): PoolStats
}

export interface PoolStats {
  total: number
  idle: number
  waiting: number
  max: number
}

export interface HttpRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  url: string
  headers?: Record<string, string>
  body?: unknown
  idempotencyKey?: string
  /** Fires when whoever asked has stopped waiting: end the request. */
  signal?: AbortSignal
}
export interface HttpResponse {
  status: number
  headers: Record<string, string>
  body: unknown
}
export interface Http {
  request(req: HttpRequest): Promise<HttpResponse>
}

/** A stored file that goes to the model with the question. */
export interface ModelFile {
  /** Storage key. This, and never the content, is what the record of a run keeps. */
  ref: string
  filename: string
  /** Filled in by the engine right before the call, from the storage of the workspace the run belongs to. */
  data?: Uint8Array
}

export interface ModelRequest {
  model: string
  /** Optional multi-model policy (fallback, route, cascade). When omitted, `model` is used directly. */
  policy?: ModelPolicy
  system?: string
  prompt: string
  /** Stored files the model reads with the question. A model whose provider does not take files is not asked. */
  files?: ModelFile[]
  /** JSON schema the answer must follow (structured output). */
  schema?: unknown
  /** The fields of the answer that decide a vote between models. Without it the whole answer has to be the same. */
  voteOn?: string[]
  /** Capabilities required from the chosen model (checked against catalog metadata when available). */
  capabilities?: ModelCapability[]
  temperature?: number
  /** Optional deterministic sampling seed (used by providers that support it). */
  seed?: number
  maxTokens?: number
  /** The first this many characters of `prompt` are the same from call to call, so a provider may cache them. */
  cachePrefixChars?: number
  /** Optional per-call timeout in milliseconds. */
  timeoutMs?: number
  /** Fires when whoever asked has stopped waiting: a provider ends its request. */
  signal?: AbortSignal
  /** Metadata for the recorder, router, and gateway. */
  meta?: { promptKey?: string; nodeId?: string; tenantId?: string; customer?: string; attempt?: number; /** Which try of this one call the gateway is on (1 = first), when it retries a busy provider. */ providerTry?: number; /** The model that answers for a stand-in (see `TuningSnapshot.runWith`). */ runWith?: string }
  /** Told when the call starts and stops waiting in line for its provider, so that the wait is not counted as work. */
  onWait?: (waiting: boolean) => void
}
export interface ModelResponse {
  text: string
  json?: unknown
  model: string
  provider: string
  tokensIn: number
  tokensOut: number
  costUsd: number
  /** The part of `tokensIn` the provider read from its prompt cache, and the part it wrote to it. */
  cachedTokens?: number
  cacheWriteTokens?: number
  /** Routing/gateway metadata populated by ModelGateway. */
  requestedModel?: string
  strategy?: ModelPolicy['strategy'] | 'single'
  triedModels?: string[]
  fallbackReason?: string
  latencyMs?: number
  /** `plan`: a subscription answered, so the call has no price of its own and `costUsd` is 0 whatever the catalog says. */
  billing?: 'plan'
  /** Busy-provider errors the gateway waited out and retried before this answer (one line per failed try). */
  providerRetries?: string[]
}
export interface Model {
  generate(req: ModelRequest): Promise<ModelResponse>
}
export interface ModelProvider {
  name: string
  supports(model: string): boolean
  /** True: it sends `files` along. Without it a request with files is refused, never answered without them. */
  takesFiles?: boolean
  generate(req: ModelRequest): Promise<ModelResponse>
  /** For a provider that takes a few calls at once: waits for a turn and returns what gives it back. The time limit of a call starts after it. */
  turn?(signal?: AbortSignal): Promise<() => void>
}

/** Object storage for files (attachments, originals). */
export interface Documents {
  put(key: string, data: Uint8Array | string, meta?: { contentType?: string }): Promise<void>
  get(key: string): Promise<{ data: Uint8Array; contentType?: string } | undefined>
  exists(key: string): Promise<boolean>
  list(prefix: string): Promise<string[]>
  delete(key: string): Promise<void>
}

export interface Clock {
  now(): Date
}

/** A vault the console may write to (the browser form). Reading is the Vault part; nothing ever hands a stored value back to a browser. */
export interface WritableVault extends Vault {
  set(ref: string, value: string): Promise<void>
  delete(ref: string): Promise<boolean>
  /** The names stored, never the values. */
  names(): Promise<string[]>
}

export interface Vault {
  get(ref: string): Promise<string | undefined>
}

/** Encrypts a value that is kept in the database. `aad` names its owner: a sealed value opens only with the same one. */
export interface Sealer {
  /** Whether there is a key to seal with. */
  available(): boolean
  seal(plain: string, aad: string): string
  open(sealed: string, aad: string): string
}

export interface QueueMessage<T = unknown> {
  id: string
  tenantId: string
  queue: string
  payload: T
  attempts: number
}
export interface Queue {
  enqueue(msg: { tenantId: string; queue: string; payload: unknown; runAt?: Date; dedupeKey?: string }): Promise<{ id: string; deduped: boolean }>
  /** Take the next ready message, or undefined. Honours per-tenant limits. */
  claim(queue: string, opts?: { workerId?: string }): Promise<QueueMessage | undefined>
  /** `attempts` (as claimed) makes it count only while this claim still holds the message. */
  complete(id: string, attempts?: number): Promise<void>
  /** Hand a claimed message back without spending the attempt: the worker is stopping, nothing was wrong with the job. */
  release(id: string, attempts: number): Promise<void>
  /** Give a claimed message back. `final` is true when its attempts are used up and it will not run again. */
  fail(id: string, error: string, opts?: { retryInMs?: number; attempts?: number }): Promise<{ final: boolean }>
  /** Says the worker is still busy, so the message is not taken back as stale. False when the claim no longer holds it. */
  touch(id: string, attempts?: number): Promise<boolean | void>
}

export interface EventSink {
  write(event: Omit<PlatformEvent, 'ts'> & { ts?: string }): Promise<void>
}

export interface HumanAnswer {
  decision: string
  changes?: Record<string, unknown>
  by?: string
  comment?: string
}

export interface ModelCallOptions {
  /** Returned to the box when the prompt was built from the store. */
  promptVersions?: string[]
}

export interface ResolvedPrompt {
  key: string
  /** Final text with the values filled in. */
  text: string
  /** Text before the box's values are filled in (base, the customer's text and values, memories). Replay re-renders this. */
  template: string
  /** Version ids that went into the text: base, customer layer, memories. */
  versions: string[]
  memoryIds: string[]
}

/** What a component sees. Never a driver, a URL or a secret. */
export interface ComponentContext {
  runId: string
  tenantId: string
  nodeId: string
  /** 1 for the first try, 2 for the first retry. */
  attempt: number
  /** Why earlier tries failed, for the model to read. */
  feedback: string[]
  customer?: string
  /**
   * True when the run is a turn of a conversation that the assistant service started, or a replay of such a run.
   * The engine sets it from how the run was started, never from the input, so a caller of the route that starts
   * runs cannot claim it. Only then does the assistant box take the settings that came with the message.
   */
  chatTurn?: boolean
  /**
   * Fires when this try is over: it took longer than the box's `timeout`, or the pass stopped. Every other member here
   * already refuses from then on; a box that waits on something of its own should watch it too.
   */
  signal: AbortSignal
  /** Same for the same run and box, so outside systems can ignore a repeated write. */
  idempotencyKey: string
  /** True during replay and shadow runs: Actions must not write. */
  dryRun: boolean
  prompt(key: string, vars?: Record<string, unknown>): Promise<ResolvedPrompt>
  model: Model
  tools: { call<T = unknown>(name: string, input: unknown): Promise<T> }
  connections: { database(name: string): Promise<Database>; http(name: string): Promise<Http> }
  documents: Documents
  /** Pause the run until a person answers. */
  askHuman(payload: { question: string; data?: unknown; options?: string[] }): Promise<HumanAnswer>
}

/** How a review of the platform's own library asks. A client's box only has `askHuman`. */
export interface ReviewTerms {
  /** Counts from when it was asked. When it is over the decision is `expired`. */
  dueInMs?: number
  /** Named when the time is up; it is then asked once more, with the same time again. */
  escalateTo?: string
  /** One more notice when half of the time is over. */
  remind?: boolean
  /** Different people who have to approve. One no ends it. */
  need?: number
}
export interface ReviewContext extends ComponentContext {
  askPeople(payload: { question: string; data?: unknown; options?: string[] }, terms: ReviewTerms): Promise<HumanAnswer>
}

/** What a paused run can wait for. A `person` answers a review; the others are for the platform's own waiting boxes. */
export type WaitKind = 'person' | 'time' | 'message' | 'child'
/** `closed`: the run ended first. */
export type WaitState = 'open' | 'answered' | 'expired' | 'closed'
export interface WaitOutcome {
  state: 'answered' | 'expired'
  /** When it would have ended, or did end, by itself. */
  until?: string
  result?: unknown
}

/** How a run ended that a box of another run started. */
export interface CalledResult {
  runId: string
  status: 'finished' | 'failed' | 'cancelled'
  /** What the run gave: `{ nodes: { <box>: ... } }`. */
  output?: unknown
  error?: string
}

/** What a box of the kind `wait` gets on top. Only the platform's library has such boxes, so a client's box never sees this. */
export interface WaitingContext extends ComponentContext {
  /**
   * Lets go of the run until this is over. `forMs` counts from the first time the box asks. One wait per box visit.
   * `sent` is the id of the message the run waits for a reply to.
   */
  wait(o: { kind: Exclude<WaitKind, 'person'>; until?: Date; forMs?: number; sent?: string }): Promise<WaitOutcome>
  /**
   * Starts a run of another workflow of the workspace, once per box visit, and waits for its end unless `wait` is
   * false. In a replay nothing is started: the end comes from the record.
   */
  runWorkflow(o: { workflow: string; input: unknown; wait: boolean }): Promise<Partial<CalledResult>>
}

/** Who is asking: lets a service narrow what it returns (a customer's memories stay with that customer). */
export interface ToolScope {
  tenantId: string
  workflow: string
  nodeId: string
  customer?: string
  /** `staging` for draft and staging runs: data they write is kept apart from live data. */
  environment?: 'live' | 'staging'
  runId?: string
  /** The same for every try of one visit of a box in one run, and different for everything else (`idempotencyKey` of the box). */
  step?: string
}

export type TableRow = Record<string, unknown>

/**
 * A workspace's own database tables, declared in a client folder's tables.yaml and applied by the owner. Bound to one
 * workspace. There is no SQL here on purpose: rows are inserted, found by equal values and updated by their key.
 */
export interface ClientTables {
  /** `inserted` is false when a row with that key is already there. It is left as it is, so a retry is harmless. */
  insert(table: string, row: TableRow): Promise<{ inserted: boolean }>
  /** Rows whose columns equal `where` (null matches empty), in key order. At most `limit` (100 unless said, 1000 at most). */
  find(table: string, opts?: { where?: TableRow; limit?: number }): Promise<{ rows: TableRow[] }>
  /** Changes the one row with this key. `updated` is false when there is none. */
  update(table: string, key: TableRow, set: TableRow): Promise<{ updated: boolean }>
}

/** Reads the approved memories that apply to the asking box. Counts no use; only prompts do. */
export interface MemoryReader {
  search(query: string, opts?: { limit?: number }): Promise<{ id: string; text: string; scope: string; score: number }[]>
}

export interface KnowledgePassage {
  /** What a reply cites: the document's id, with `#` and a number when the document has several passages. */
  id: string
  document: string
  title: string
  /** The headings above it. */
  heading?: string
  page: number
  text: string
  /** 0 to 1: how well it fits, from the share of the question's words it has or from its closeness in meaning. */
  match: number
  /** Its place and score in each way of searching that found it. */
  by: Record<string, { rank: number; score: number }>
  /** The web address of its document, from the document's detail `url`. Only an http or https address is given. */
  link?: string
}
export interface KnowledgeAnswer {
  found: boolean
  passages: KnowledgePassage[]
  /** The ways of searching that were used. */
  searched: string[]
  warnings: string[]
  /** Set when a model sorted what the search found: how many passages it read, and how many of the ones here it named itself. */
  sorted?: { model: string; read: number; chosen: number }
}
/** Searches the documents of the workspace (see packages/documents/src/knowledge). */
export interface KnowledgeReader {
  search(base: string, question: string, opts?: { take?: number; tags?: string[]; signal?: AbortSignal; /** The model of the box that asks, so that its run counts and keeps the call. */ model?: Model }): Promise<KnowledgeAnswer>
  /** The collections this scope may read. */
  bases?(): Promise<{ name: string; title: string; customer?: string }[]>
}

/**
 * The services a tool may use besides the file store. To give tools a new capability: add its interface here,
 * implement it in `services`, and add one line to `toolServices` in `apps/control-api/src/platform.ts`.
 * Tools are recorded and replayed like any outside call, so a capability added this way is replay-exact for free.
 */
export interface ToolServices {
  memory?: MemoryReader
  tables?: ClientTables
  knowledge?: KnowledgeReader
}
export type ToolServiceFactories = { [K in keyof ToolServices]: (scope: ToolScope) => NonNullable<ToolServices[K]> }

/** Lets a long tool (a coding agent on a local runner) write progress events into the run's event log while it works. */
export type ToolEmit = (data: Record<string, unknown>) => Promise<void>

export interface ToolDeps extends ToolServices {
  documents: Documents
  scope: ToolScope
  emit?: ToolEmit
  /** Fires when the box stops waiting for this call. A long tool stops its work. */
  signal?: AbortSignal
  /** The model of the box that calls the tool: a call is recorded, limited and paid for like the box's own. */
  model?: Model
}

export interface Tool {
  name: string
  description?: string
  /** JSON schema of the input, when the tool has one (MCP tools do). */
  inputSchema?: unknown
  /**
   * What an action box is told in a replay when this call is not in the record, so the replay can carry on without
   * doing it. `read` marks a call that asks for data: with no recorded run at all it stays a miss.
   */
  standIn?: { answer: unknown; read?: boolean; /** Also in a box that is not an Action. */ anyBox?: boolean }
  /**
   * The tool only looks data up: a call stores and changes nothing. The list of tools an assistant may be given says
   * so to the person who ticks it. It changes nothing about how a run or a replay goes (that is `standIn`).
   */
  readOnly?: boolean
  call(input: unknown, deps: ToolDeps): Promise<unknown>
}

/** Resolves a tenant-scoped tool dynamically (e.g. per-tenant MCP servers) without sharing across tenants. */
export type TenantToolResolver = (tenantId: string, name: string) => Promise<Tool | undefined>

/** The bits of tuning a bundle freezes. */
export interface TuningSnapshot {
  /** prompt key -> prompt version id */
  prompts: Record<string, string>
  /** box id -> config values that override the workflow file (model, tries, thresholds) */
  nodeConfig: Record<string, Record<string, unknown>>
  /**
   * The model that answers for the steps that name only a stand-in: a program on the owner's computer (`local/codex`) or
   * a real model. Set when the deployment is made and never changed in it. Absent: the stand-ins give practice answers.
   */
  runWith?: string
}

/**
 * What a run holds of its customer from its first start until it ends, also over a pause of days: the name, the values for
 * `{{customer.x}}`, and the version ids of the customer's own texts, one per prompt at most.
 */
export interface CustomerPin {
  name: string | null
  values: Record<string, string>
  texts: string[]
}

export interface PromptStore {
  /** What a run of this customer starts with. `draft`: the drafts of the texts where there are any, else the live ones. */
  pinCustomer?(tenantId: string, customer: string, draft: boolean): Promise<CustomerPin>
  resolve(args: {
    tenantId: string
    key: string
    vars?: Record<string, unknown>
    customer?: string
    /** Without one, the customer's live texts and values of now are used. */
    customerPin?: CustomerPin
    /**
     * Not a live run: a `{{customer.x}}` with no value and no default is always an error. In a live run it is one too, except in
     * a text saved before that was so, where the place stays as it was written.
     */
    strict?: boolean
    workflow?: string
    nodeId?: string
    /** Version id frozen in the run's bundle. */
    pinnedVersionId?: string
    /** Replace the base text (replay with a changed prompt). */
    overrideText?: string
  }): Promise<ResolvedPrompt>
}

export interface ConnectionFactory {
  database(tenantId: string, name: string, env: string): Promise<Database>
  http(tenantId: string, name: string, env: string): Promise<Http>
}

export interface BudgetLimits {
  maxCostUsd?: number
  maxTokens?: number
  maxSteps?: number
  maxSeconds?: number
}
export interface BudgetGuard {
  runLimits(tenantId: string, workflow: string): Promise<BudgetLimits>
  /** Throws when the tenant is over its daily limit. */
  checkTenant(tenantId: string): Promise<void>
  record(tenantId: string, usage: { costUsd: number; tokens: number; runs?: number }): Promise<void>
}

export interface PolicyRule {
  id: string
  /** Component glob such as `actions/*`. */
  component: string
  /** Path into the box's input, compared to a number. */
  when: { path: string; gt?: number; lt?: number; equals?: unknown }
  /** `block` stops the run; `review` allows it only when a person approved exactly this earlier in the run. */
  then: 'block' | 'review'
  message?: string
}
export interface PolicyEngine {
  rules(tenantId: string, workflow: string): Promise<PolicyRule[]>
}

export interface Mailbox {
  /** New messages since the last committed call. */
  fetchNew(): Promise<RawEmail[]>
  /**
   * Called after the last `fetchNew` was worked through, with the ids of the messages that could not be taken in. The
   * mailbox moves on and offers those again later; without this call, all of them come again. Returns the ones that
   * have now failed often enough to tell somebody, each once.
   */
  commit?(failed: string[]): Promise<string[]>
}
export interface RawEmail {
  /** Set when the message itself could not be read; it counts as failed. */
  unreadable?: string
  messageId: string
  from: string
  to?: string
  subject: string
  body: string
  attachments?: { filename: string; contentType: string; data: Uint8Array | string }[]
  /** The message ids it answers: the last one, and the whole line before it. */
  inReplyTo?: string
  references?: string[]
  /** The conversation it belongs to, where the mail system keeps one (Gmail). */
  threadId?: string
  /** Written by a program: an out of office note, a delivery report. */
  automatic?: boolean
  /** When the sender's mail program says it was sent, as a date with a time. Anybody can write a wrong one there. */
  date?: string
}
export interface Broker {
  subscribe(queue: string, handler: (msg: { id: string; body: unknown }) => Promise<void>): Promise<() => void>
  publish(queue: string, body: unknown): Promise<void>
}

export interface RunCreator {
  createRun(req: {
    tenantId: string
    workflow: string
    input: unknown
    triggerKind: string
    dedupeKey?: string
    customer?: string
    label?: string
    test?: boolean
    bundleId?: string
    /** The run this one was made from. */
    parentRunId?: string
    meta?: Record<string, unknown>
    /** The workflow the caller asked for, when the customer has another one. A repeat is told by this one. */
    askedWorkflow?: string
    /** How the customer was recognised: the kind of rule and the header or field it looks at, never what stood there. */
    recognised?: { by: string; place?: string }
  }): Promise<{ runId: string; deduped: boolean }>
  /** The run a message already started, whatever workflow it went to. */
  findRun(tenantId: string, askedWorkflow: string, dedupeKey: string): Promise<string | undefined>
}

export interface RunProcessor {
  /**
   * `retryAt`: a box waits to try again; start the run again at that time. `reviewId`: the review `resume` answers;
   * an answer for a review the run is no longer waiting at is ignored. `waitId`: the wait that is over; a run that waits
   * for something else by now is left alone. `signal`: stop the pass, it is not ours any more.
   */
  process(tenantId: string, runId: string, resume?: HumanAnswer, opts?: { reviewId?: string; waitId?: string; signal?: AbortSignal }): Promise<{ status: string; retryAt?: Date }>
  markFailed(tenantId: string, runId: string, error: string): Promise<void>
}

export interface Replayer {
  /** Runs a bundle on an input with no recorded run: see `RunEngine.replayInput`. */
  replayInput(o: { tenantId: string; workflow: string; input: unknown; bundleId: string; allowLiveModel?: boolean }): Promise<{ runId: string; status: string }>
  replay(o: {
    tenantId: string
    sourceRunId: string
    bundleId?: string
    promptTexts?: Record<string, string>
    useBundlePrompts?: boolean
    allowLiveModel?: boolean
  }): Promise<{ runId: string; status: string }>
}
export * from './mail.ts'
export * from './recording.ts'
export * from './child-env.ts'
export * from './state.ts'
export * from './waits.ts'
export * from './messages.ts'
export * from './called-runs.ts'
export * from './model-files.ts'
export * from './assistants.ts'
