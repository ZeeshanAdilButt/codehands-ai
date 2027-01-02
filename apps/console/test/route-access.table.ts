/**
 * One rule for every route the server can register. `route-access.test.ts` fails when a route has none, so a new route
 * is not shipped until someone has said who it is for.
 *
 * - public: no sign-in, and why that is safe
 * - self: the signed-in person's own account
 * - global: no workspace data, or the whole agency's by design
 * - local: the machine the console runs on
 * - workspace: one workspace's data. It is called with workspace B's ids under workspace A's header, and must give
 *   nothing of B away and change nothing of B's. `control` is what the same call answers under B's own header, which
 *   shows the ids in it are real.
 * - key: a route for other products (/v1/x). It opens to a key of a workspace and to nothing else, and the workspace
 *   comes from the key, so there is no header to ask for another one with. It is called by a signed-in person (401),
 *   by a key of workspace A with workspace B's names and ids (nothing of B, nothing of B changed), and by a key of B
 *   (`control`). What one key may reach inside its own workspace is checked in tests/external-api-isolation.test.ts.
 */

/** What was made in workspace B (the same names exist in workspace A, with other content). */
export interface Fixtures {
  document: string
  wf: string
  run: string
  liveRun: string
  review: string
  bundle: string
  box: string
  testCase: string
  /** The place of the case in the client folder that holds this workspace's own words. */
  folderCase: string
  memory: string
  judge: string
  rule: string
  alert: string
  schedule: string
  budget: string
  proposal: string
  /** A second one, so that approving and rejecting each find one still waiting. */
  otherProposal: string
  invitation: string
  member: string
  user: string
  interview: string
  build: string
  /** A conversation with the assistant `shared-assistant`. */
  conversation: string
  /** A key for other products, made through the console. */
  apiKey: string
  /** A conversation with `open-assistant`, the one that is open to other products. */
  openConversation: string
}

export type Entry =
  | { kind: 'public' | 'self' | 'global' | 'local'; why: string }
  | {
      kind: 'key'
      /** The scope a key needs, as the permission table has it. */
      scope: string
      params?: Record<string, (f: Fixtures) => string>
      body?: (f: Fixtures) => unknown
      /** Statuses expected from a key of B. Default 200, 201, 202. */
      control?: number[]
      /** A write (not GET) that changes nothing. */
      reads?: true
    }
  | {
      kind: 'workspace'
      params?: Record<string, (f: Fixtures) => string>
      query?: (f: Fixtures) => string
      body?: (f: Fixtures) => unknown
      /** Statuses expected under B's own header. Default 200, 201, 202. */
      control?: number[]
      /** A write (not GET) that changes nothing, so B's data is not expected to differ after the control call. */
      reads?: true
      /** Why a read may answer A and B alike (there is nothing of the kind to seed). */
      same?: string
      /** Why there is no control call for this route. */
      noControl?: string
    }

type W = Omit<Extract<Entry, { kind: 'workspace' }>, 'kind'>
const w = (o: W = {}): Entry => ({ kind: 'workspace', ...o })
const pub = (why: string): Entry => ({ kind: 'public', why })
const self = (why: string): Entry => ({ kind: 'self', why })
const global = (why: string): Entry => ({ kind: 'global', why })
const local = (why: string): Entry => ({ kind: 'local', why })
const x = (scope: string, o: Omit<Extract<Entry, { kind: 'key' }>, 'kind' | 'scope'> = {}): Entry => ({ kind: 'key', scope, ...o })

const run = { id: (f: Fixtures) => f.run }
const wf = { name: (f: Fixtures) => f.wf }
const client = { name: () => 'acme' }
const conn = { name: () => 'shared-conn' }
const key = { key: () => 'shared-prompt' }
const customer = { id: () => 'shared-customer' }
const judge = { id: (f: Fixtures) => f.judge }
const base = { base: () => 'shared-base' }
const doc = { ...base, id: () => 'shared-document' }
const assistant = { name: () => 'shared-assistant' }
// what the routes for other products are called with: a collection and an assistant that are open to them
const open = { name: () => 'open-base' }
const openDoc = { ...open, id: () => 'open-document' }
const openAssistant = { name: () => 'open-assistant' }
const openTalk = { id: (f: Fixtures) => f.openConversation }
const memory = { id: (f: Fixtures) => f.memory }
const rule = { id: (f: Fixtures) => f.rule }
const sched = { id: (f: Fixtures) => f.schedule }
const iv = { id: (f: Fixtures) => f.interview }
const build = { id: (f: Fixtures) => f.build }

const signIn = 'part of signing in: the handler checks a password, a one-time token or a challenge'
const people = 'accounts are agency wide; only the agency owner'
const projects = 'the Projects area of this machine'

export const TABLE: Record<string, Entry> = {
  // ---- outside /v1 and /api ----
  'GET /healthz': pub('says only that the process is up'),
  'GET /readyz': pub('database up and missing migration numbers'),
  'POST /hooks/slack/:tenantId': pub('the Slack signature of that workspace; 401 while Slack buttons are off'),
  'GET /hr/:token': pub('the signed link of one member for one review; without it only says the link is not valid'),
  'POST /hr/:token': pub('the same link; the member is checked again before the answer counts'),
  'GET /metrics': pub('numbers only, for whoever holds AP_METRICS_TOKEN; 404 without one'),
  'POST /desktop/session': pub('takes the launch secret the desktop app made'),

  // ---- sign-in and one's own account ----
  'GET /v1/auth/status': pub('says whether set-up is needed'),
  'POST /v1/auth/setup': pub(signIn),
  'POST /v1/auth/login': pub(signIn),
  'POST /v1/auth/guest': pub('refused unless the installation lets guests in; then it opens the sample workspace, for reading only'),
  'POST /v1/auth/password-reset/request': pub(signIn),
  'POST /v1/auth/password-reset/confirm': pub(signIn),
  'GET /v1/auth/invitations/:token': pub(signIn),
  'POST /v1/auth/invitations/:token/accept': pub(signIn),
  'GET /v1/auth/oauth/:provider/start': pub(signIn),
  'GET /v1/auth/oauth/:provider/callback': pub(signIn),
  'GET /v1/auth/two-factor/challenge': pub(signIn),
  'POST /v1/auth/two-factor/verify': pub(signIn),
  'POST /v1/auth/two-factor/enroll/start': pub(signIn),
  'POST /v1/auth/two-factor/enroll/confirm': pub(signIn),
  'GET /v1/oauth/google/email/callback': pub('the answer of Google, tied to the browser that started it'),
  'POST /v1/ingress/slack/:tenantId/:source': pub('checked by the Slack signature of that workspace'),
  'GET /v1/auth/two-factor': self('own two-step sign-in'),
  'POST /v1/auth/two-factor/start': self('own two-step sign-in'),
  'POST /v1/auth/two-factor/confirm': self('own two-step sign-in'),
  'POST /v1/auth/two-factor/disable': self('own two-step sign-in'),
  'POST /v1/auth/two-factor/recovery-codes': self('own two-step sign-in'),
  'POST /v1/auth/logout': self('own session'),
  'GET /v1/auth/me': self('own account'),
  'POST /v1/auth/password': self('own password'),
  'GET /v1/auth/sessions': self('own sessions'),
  'DELETE /v1/auth/sessions/:id': self('own sessions'),
  'POST /v1/auth/sessions/end-others': self('own sessions'),

  // ---- workspaces, members and accounts ----
  'GET /v1/workspaces': global('lists the workspaces the person may see'),
  'POST /v1/workspaces': global('the agency makes a workspace'),
  'PATCH /v1/workspaces/:id': global('the agency names the workspace in the path'),
  'GET /v1/members': global('the handler narrows the list to what the person may see'),
  'PUT /v1/members/:id': global('the handler checks the member is one the person may manage'),
  'DELETE /v1/members/:id': global('the handler checks the member is one the person may manage'),
  'GET /v1/invitations': global('the handler narrows the list to what the person may see'),
  'POST /v1/invitations': global('the handler checks the workspace of the invitation'),
  'DELETE /v1/invitations/:id': global('the handler checks the invitation is one the person may manage'),
  'GET /v1/users': global(people),
  'POST /v1/users/:id/disable': global(people),
  'POST /v1/users/:id/enable': global(people),
  'POST /v1/users/:id/reset-link': global(people),
  'POST /v1/users/:id/two-factor/reset': global(people),
  'GET /v1/outbox': global(people),
  'GET /v1/account-events': global(people),
  'GET /v1/security/two-factor': global(people),
  'PUT /v1/security/two-factor': global(people),

  // ---- the library and other things with no workspace data ----
  'GET /v1/components': global('the component library of this install'),
  'GET /v1/blueprints': global('the blueprint library'),
  'GET /v1/blueprints/:name': global('the blueprint library'),
  'GET /v1/connector-library': global('what can be connected'),
  'POST /v1/workflows/validate': global('checks the text sent with the request'),
  'POST /v1/schedules/preview': global('works out times from the text sent with the request'),
  'POST /v1/ingress/poll': global('the agency asks every mailbox to be read; answers with counts'),
  'GET /v1/oauth/google/email/start': global('builds a Google sign-in address for the chosen workspace; nothing is read'),

  // ---- the client's own view ----
  'GET /v1/client/overview': w(),
  'GET /v1/client/runs': w(),
  'GET /v1/client/runs/:id': w({ params: { id: (f) => f.liveRun } }),
  'GET /v1/client/costs': w(),

  // ---- review ----
  'GET /v1/reviews': w(),
  'GET /v1/reviews/history': w(),
  'GET /v1/reviews/:id': w({ params: { id: (f) => f.review } }),
  'POST /v1/reviews/:id/answer': w({ params: { id: (f) => f.review }, body: () => ({ decision: 'rejected', comment: 'no' }) }),
  'GET /v1/feedback': w(),

  // ---- runs ----
  'POST /v1/workflows/:name/runs': w({ params: wf, body: () => ({ input: {} }) }),
  'GET /v1/runs': w(),
  'GET /v1/run-list': w(),
  'GET /v1/runs/:id': w({ params: run }),
  'GET /v1/runs/:id/events': w({ params: run }),
  'GET /v1/runs/:id/stream': w({ params: run }),
  'GET /v1/runs/:id/trace': w({ params: run }),
  'GET /v1/runs/:id/steps/:node': w({ params: { ...run, node: (f) => f.box } }),
  'GET /v1/runs/:id/document': w({ params: run, query: (f) => `ref=${encodeURIComponent(f.document)}` }),
  'GET /v1/runs/:id/data': w({ params: run, same: 'names of systems and tables only' }),
  'GET /v1/data': w({ same: 'both have the same connections and no recorded call' }),
  'GET /v1/data/rows': w({ query: () => 'system=shared-conn&table=orders', same: 'no seeded run wrote to an outside system' }),
  'POST /v1/runs/:id/cancel': w({ params: run, body: () => ({}), reads: true }),
  // the run in this test waits for nothing, so its own workspace gets a conflict
  'POST /v1/runs/:id/practice': w({ params: run, body: () => ({ do: 'time' }), control: [409], reads: true }),
  'POST /v1/runs/:id/replay': w({ params: run, body: () => ({}) }),
  'POST /v1/runs/:id/mark-correct': w({ params: run, body: () => ({ name: 'marked' }), control: [201, 409], reads: true }),
  'GET /v1/runs/:id/human-label': w({ params: run }),
  'PUT /v1/runs/:id/human-label': w({ params: run, body: () => ({ label: 'fail' }) }),
  'GET /v1/queue': global('counts of the one queue, for the agency'),

  // ---- workflows and deployments ----
  'GET /v1/workflows': w(),
  'GET /v1/workflows/:name': w({ params: wf }),
  'GET /v1/workflows/:name/graph': w({ params: wf }),
  'GET /v1/workflows/:name/needs-code': w({ params: wf, same: 'no box of the seeded workflow needs code' }),
  'GET /v1/workflows/:name/boxes/:nodeId/runs': w({ params: { ...wf, nodeId: (f) => f.box } }),
  'GET /v1/workflows/:name/compare': w({ params: wf, query: (f) => `from=${f.bundle}&to=${f.bundle}` }),
  'GET /v1/workflows/:name/deployments': w({ params: wf }),
  'GET /v1/workflows/:name/deployments/:id/files': w({ params: { ...wf, id: (f) => f.bundle } }),
  'GET /v1/components/:folder/:name/usage': w({ params: { folder: () => 'triggers', name: () => 'email' } }),
  'POST /v1/workflows/:name/bundles': w({ params: wf, body: (f) => ({ baseBundleId: f.bundle }) }),
  'POST /v1/workflows/:name/labels': w({ params: wf, body: (f) => ({ label: 'staging', bundleId: f.bundle }), control: [200] }),
  'POST /v1/workflows/:name/rollback': w({ params: wf, body: () => ({ label: 'draft' }) }),
  'POST /v1/workflows/:name/bundles/:bundleId/score': w({ params: { ...wf, bundleId: (f) => f.bundle } }),
  'GET /v1/bundles/:id/test-results': w({ params: { id: (f) => f.bundle } }),
  'POST /v1/workflows/:name/cost-estimate': w({ params: wf, body: () => ({}), control: [200, 400], reads: true }),
  'GET /v1/workflows/:name/failure-clusters': w({ params: wf }),

  // ---- tests ----
  'GET /v1/workflows/:name/tests': w({ params: wf }),
  'GET /v1/workflows/:name/test-matrix': w({ params: wf }),
  'GET /v1/workflows/:name/test-compare': w({ params: wf, query: (f) => `bundles=${f.bundle}` }),
  'POST /v1/workflows/:name/tests': w({ params: wf, body: (f) => ({ name: 'added', input: {}, expected: { nodes: { [f.box]: { note: 'x' } } } }) }),
  'POST /v1/workflows/:name/tests/import': w({ params: wf, body: (f) => ({ format: 'json', text: JSON.stringify([{ name: 'imported', input: {}, expected: { nodes: { [f.box]: { note: 'x' } } } }]) }) }),
  'GET /v1/workflows/:name/tests/export': w({ params: wf }),
  'PATCH /v1/tests/:id': w({ params: { id: (f) => f.testCase }, body: () => ({ name: 'renamed' }) }),
  'DELETE /v1/tests/:id': w({ params: { id: (f) => f.testCase } }),
  'GET /v1/workflows/:name/test-rules': w({ params: wf, same: 'empty in both: rules of its own would change how the seeded cases are scored' }),
  'PUT /v1/workflows/:name/test-rules': w({ params: wf, body: () => ({ rules: [] }), reads: true }),

  // ---- prompts and memory ----
  'GET /v1/prompts': w(),
  'GET /v1/prompts/:key': w({ params: key }),
  'GET /v1/prompts/:key/metrics': w({ params: key }),
  'GET /v1/prompt-metrics': w(),
  'POST /v1/prompts/:key/versions': w({ params: key, body: () => ({ text: 'another version' }) }),
  'PUT /v1/prompts/:key/labels/:label': w({ params: { ...key, label: () => 'staging' }, body: () => ({ version: 1 }) }),
  'PUT /v1/prompts/:key/layers/:customer': w({ params: { ...key, customer: () => 'shared-customer' }, body: () => ({ text: 'another layer' }) }),
  'GET /v1/customer-texts': w(),
  'GET /v1/prompt-use': w({ same: 'names, labels and version numbers, which are the same in both' }),
  'GET /v1/prompts/:key/customers': w({ params: key }),
  'GET /v1/prompts/:key/customer-metrics': w({ params: key, same: 'no seeded run uses this prompt' }),
  'POST /v1/prompts/:key/customers/:customer/versions': w({ params: { ...key, customer: () => 'shared-customer' }, body: () => ({ text: 'a draft' }) }),
  'PUT /v1/prompts/:key/customers/:customer/labels/:label': w({ params: { ...key, customer: () => 'shared-customer', label: () => 'live' }, body: () => ({ version: 1 }) }),
  'POST /v1/prompts/:key/preview': w({ params: key, body: () => ({ customer: 'shared-customer' }), reads: true }),

  // ---- documents to answer from ----
  'GET /v1/knowledge': w(),
  'POST /v1/knowledge': w({ body: () => ({ title: 'Another base' }) }),
  'GET /v1/knowledge/:base': w({ params: base }),
  'PATCH /v1/knowledge/:base': w({ params: base, body: () => ({ title: 'changed' }) }),
  'POST /v1/knowledge/:base/documents': w({ params: base, body: () => ({ title: 'New', data: 'Some text.' }) }),
  'GET /v1/knowledge/:base/documents/:id': w({ params: { ...base, id: () => 'shared-document' } }),
  'POST /v1/knowledge/:base/documents/:id/preview': w({ params: { ...base, id: () => 'shared-document' }, body: () => ({ by: 'size', size: 500, overlap: 0 }), reads: true }),
  'PATCH /v1/knowledge/:base/documents/:id': w({ params: { ...base, id: () => 'shared-document' }, body: () => ({ tags: ['changed'] }) }),
  // no embedding model is chosen, so the control is told to choose one
  'POST /v1/knowledge/:base/vectors': w({ params: base, control: [400] }),
  'POST /v1/knowledge/:base/context': w({ params: base, control: [400] }),
  'POST /v1/knowledge/:base/search': w({ params: base, body: () => ({ question: 'anything' }), reads: true }),
  'GET /v1/knowledge/:base/questions': w({ params: base }),
  'POST /v1/knowledge/:base/questions': w({ params: base, body: () => ({ question: 'another', documents: [] }) }),
  'POST /v1/knowledge/:base/compare': w({ params: base, reads: true }),
  // the seeded document was replaced once, so version 1 is an earlier content that can be read and brought back
  'GET /v1/knowledge/:base/documents/:id/versions': w({ params: doc }),
  'GET /v1/knowledge/:base/documents/:id/versions/:n': w({ params: { ...doc, n: () => '1' } }),
  'POST /v1/knowledge/:base/documents/:id/versions/:n/restore': w({ params: { ...doc, n: () => '1' } }),
  // nothing is missing from the index, so nothing is written
  'POST /v1/knowledge/:base/reindex': w({ params: base, body: () => ({}), reads: true }),
  'POST /v1/knowledge/:base/bench': w({ params: base, body: () => ({ a: {}, b: { search: { take: 2 } }, save: true }) }),
  'GET /v1/knowledge/:base/bench': w({ params: base }),
  'DELETE /v1/knowledge/:base/questions/:id': w({ params: { ...base, id: () => '1' } }),
  'DELETE /v1/knowledge/:base/documents/:id': w({ params: { ...base, id: () => 'shared-document' } }),
  'DELETE /v1/knowledge/:base': w({ params: base }),

  // ---- chat assistants and their conversations ----
  'GET /v1/assistants': w(),
  'POST /v1/assistants': w({ body: () => ({ title: 'Another assistant' }) }),
  'GET /v1/assistants/tools': w({ same: 'the tools of the platform, and no connection of either workspace names a tool' }),
  'GET /v1/assistants/:name': w({ params: assistant }),
  'PATCH /v1/assistants/:name': w({ params: assistant, body: () => ({ title: 'changed' }) }),
  // a message that carries a conversation of B: under A's header there is no such conversation
  'POST /v1/assistants/:name/ask': w({ params: assistant, body: (f) => ({ message: 'And then?', conversation: f.conversation }) }),
  'GET /v1/assistants/:name/conversations': w({ params: assistant }),
  'GET /v1/conversations/:id': w({ params: { id: (f) => f.conversation } }),
  'DELETE /v1/assistants/:name': w({ params: assistant }),

  // ---- keys for other products ----
  'GET /v1/api-keys': w(),
  'POST /v1/api-keys': w({ body: () => ({ name: 'another key', scopes: ['chat'] }) }),
  'DELETE /v1/api-keys/:id': w({ params: { id: (f) => f.apiKey } }),

  // ---- what another product calls with a key ----
  'GET /v1/x/collections': x('documents.read'),
  'POST /v1/x/collections': x('settings.write', { body: () => ({ title: 'Another open base' }) }),
  'GET /v1/x/collections/:name': x('settings.read', { params: open }),
  'PATCH /v1/x/collections/:name': x('settings.write', { params: open, body: () => ({ title: 'changed' }) }),
  'GET /v1/x/collections/:name/documents': x('documents.read', { params: open }),
  'POST /v1/x/collections/:name/documents': x('documents.write', { params: open, body: () => ({ title: 'New', data: 'Some text.' }) }),
  'GET /v1/x/collections/:name/documents/:id': x('documents.read', { params: openDoc }),
  'PUT /v1/x/collections/:name/documents/:id': x('documents.write', { params: openDoc, body: () => ({ data: 'Other words under the same id.' }) }),
  'POST /v1/x/collections/:name/reindex': x('documents.write', { params: open, body: () => ({}), reads: true }),
  'POST /v1/x/collections/:name/search': x('documents.read', { params: open, body: () => ({ question: 'what does the document say' }), reads: true }),
  'GET /v1/x/assistants': x('chat'),
  'GET /v1/x/assistants/:name': x('chat', { params: openAssistant }),
  'PATCH /v1/x/assistants/:name': x('settings.write', { params: openAssistant, body: () => ({ title: 'changed' }) }),
  // a message that carries a conversation of B, and the two routes that read one
  'POST /v1/x/assistants/:name/ask': x('chat', { params: openAssistant, body: (f) => ({ message: 'And then?', conversation: f.openConversation }) }),
  'GET /v1/x/conversations/:id': x('chat', { params: openTalk }),
  'GET /v1/x/conversations/:id/turns/:turn': x('chat', { params: { ...openTalk, turn: () => '1' } }),
  'DELETE /v1/x/collections/:name/documents/:id': x('documents.write', { params: openDoc }),

  // ---- customers of a client ----
  'GET /v1/customers': w(),
  'GET /v1/customers/:id': w({ params: customer }),
  'POST /v1/customers': w({ body: () => ({ name: 'Another customer' }) }),
  'PATCH /v1/customers/:id': w({ params: customer, body: () => ({ note: 'changed' }) }),
  'POST /v1/customers/:id/match-test': w({ params: customer, body: () => ({ sample: 'someone@shared.example' }), reads: true }),
  'POST /v1/customers/:id/archive': w({ params: customer }),
  'POST /v1/customers/:id/restore': w({ params: customer }),
  'GET /v1/memories': w(),
  'POST /v1/memories': w({ body: () => ({ scope: 'global', text: 'another memory' }) }),
  'POST /v1/memories/:id/approve': w({ params: memory }),
  'POST /v1/memories/:id/reject': w({ params: memory, control: [200, 409], reads: true }),
  'POST /v1/memories/:id/retire': w({ params: memory }),
  'POST /v1/memories/:id/widen': w({ params: memory, body: () => ({ to: 'global' }), control: [200, 400] , reads: true }),
  'GET /v1/memory-suggestions': w({ same: 'worked out from corrections of answered reviews; not seeded' }),
  'POST /v1/memory-suggestions': w({ body: (f) => ({ workflow: f.wf, nodeId: f.box, model: 'fake-fast' }), reads: true, control: [201, 400, 404, 409] }),

  'GET /v1/recording-policy': w(),
  'PUT /v1/recording-policy': w({ body: () => ({ fields: ['changed'] }) }),

  // ---- connections, sources, models ----
  'GET /v1/connections': w(),
  'PUT /v1/connections/:name': w({ params: conn, body: () => ({ kind: 'rest', settings: { baseUrl: 'http://127.0.0.1:9/changed' } }) }),
  'PUT /v1/connections/:name/setup': w({ params: conn, body: () => ({ kind: 'rest', values: { baseUrl: 'http://127.0.0.1:9/set-up', authType: 'none' } }) }),
  'PUT /v1/connections/:name/secret': w({ params: conn, body: () => ({ secret: { token: 'x' } }), control: [200, 400], reads: true }),
  'DELETE /v1/connections/:name/secret': w({ params: conn, reads: true }),
  'GET /v1/features': global('what this installation can do, the same for every workspace; no names and no values'),
  'GET /v1/vault': w({ same: 'only whether secrets can be stored and how many this workspace has; no names' }),
  'POST /v1/connections/:name/test': w({ params: conn, body: () => ({}), reads: true }),
  'GET /v1/mcp-sources': w(),
  'PUT /v1/mcp-sources/:name': w({ params: { name: () => 'shared-mcp' }, body: () => ({ transportType: 'http', url: 'http://127.0.0.1:9/changed' }) }),
  'DELETE /v1/mcp-sources/:name': w({ params: { name: () => 'shared-mcp' } }),
  'GET /v1/sources': w(),
  'PUT /v1/sources/:name': w({ params: { name: () => 'shared-source' }, body: (f) => ({ kind: 'webhook', workflow: f.wf, settings: { note: 'changed' } }) }),
  'POST /v1/sources/:name/token': w({ params: { name: () => 'shared-source' } }),
  'DELETE /v1/sources/:name/token': w({ params: { name: () => 'shared-source' } }),
  // the walk pauses it first (PATCH below), so B may remove it
  'DELETE /v1/sources/:name': w({ params: { name: () => 'shared-source' } }),
  'POST /v1/ingress/:source': w({ params: { source: () => 'shared-source' }, body: () => ({}) }),
  // after the call above, which a paused trigger refuses
  'PATCH /v1/sources/:name': w({ params: { name: () => 'shared-source' }, body: () => ({ enabled: false }) }),
  'GET /v1/models': w({ same: 'both workspaces have the same stand-in models' }),
  'PUT /v1/models/:name': w({ params: { name: () => 'fake-fast' }, body: () => ({ provider: 'fake', inputPerMTok: 9 }) }),

  // ---- monitoring, budgets, audit, retention ----
  'GET /v1/monitoring/alerts': w({ same: 'worked out from old reviews and run figures; not seeded' }),
  'GET /v1/monitoring/:workflow': w({ params: { workflow: (f) => f.wf } }),
  'GET /v1/monitoring/:workflow/compare': w({ params: { workflow: (f) => f.wf } }),
  'GET /v1/budgets': w(),
  'PUT /v1/budgets/:scope': w({ params: { scope: () => 'tenant-day' }, body: () => ({ maxCostUsd: 7 }) }),
  'GET /v1/audit': w(),
  'GET /v1/retention': w(),
  'PUT /v1/retention': w({ body: () => ({ enabled: true, fullDays: 30, keptDays: 90 }) }),
  'POST /v1/retention/purge': w({ body: () => ({ days: 3650 }), reads: true }),

  // ---- judges, proposals, alerts, schedules, cost ----
  'GET /v1/judges': w(),
  'GET /v1/judges/warnings': w({ same: 'empty in both: not seeded' }),
  'POST /v1/judges': w({ body: (f) => ({ workflow: f.wf, nodeId: f.box, name: 'another', model: 'fake-fast', prompt: 'grade {{input}} {{output}}' }) }),
  'GET /v1/judges/:id': w({ params: judge }),
  'POST /v1/judges/:id/versions': w({ params: judge, body: () => ({ prompt: 'grade again {{input}} {{output}}' }) }),
  'POST /v1/judges/:id/grade': w({ params: judge, body: (f) => ({ runId: f.run }), control: [200, 400, 404, 409], reads: true }),
  'POST /v1/judges/:id/calibrate': w({ params: judge, body: () => ({}), control: [200, 400, 409], reads: true }),
  'GET /v1/judges/:id/calibrations': w({ params: judge, same: 'a calibration needs labelled runs and a model' }),
  'POST /v1/workflows/:name/prompt-proposals': w({ params: wf, body: () => ({ key: 'shared-prompt', model: 'fake-fast' }), control: [201, 400, 404, 409], reads: true }),
  'GET /v1/prompt-proposals': w(),
  'GET /v1/prompt-proposals/:id': w({ params: { id: (f) => f.proposal } }),
  'POST /v1/prompt-proposals/:id/approve': w({ params: { id: (f) => f.proposal }, body: () => ({}) }),
  'POST /v1/prompt-proposals/:id/reject': w({ params: { id: (f) => f.otherProposal } }),
  'GET /v1/alert-rules': w(),
  'POST /v1/alert-rules': w({ body: () => ({ type: 'success_drop' }) }),
  'PUT /v1/alert-rules/:id': w({ params: rule, body: () => ({ enabled: false }) }),
  'DELETE /v1/alert-rules/:id': w({ params: rule }),
  'GET /v1/alerts': w(),
  'POST /v1/alerts/evaluate': w({ reads: true }),
  'POST /v1/alerts/:id/ack': w({ params: { id: (f) => f.alert } }),
  'GET /v1/schedules': w(),
  'POST /v1/schedules': w({ body: (f) => ({ workflow: f.wf, name: 'another', intervalSeconds: 3600 }) }),
  'POST /v1/schedules/tick': w({ reads: true }),
  'GET /v1/schedules/:id': w({ params: sched }),
  'PATCH /v1/schedules/:id': w({ params: sched, body: () => ({ name: 'renamed' }) }),
  'POST /v1/schedules/:id/pause': w({ params: sched }),
  'POST /v1/schedules/:id/resume': w({ params: sched }),
  'DELETE /v1/schedules/:id': w({ params: sched }),
  'GET /v1/cost/dashboard': w(),
  'GET /v1/cost/budgets': w(),
  'PUT /v1/cost/budgets': w({ body: () => ({ scope: 'tenant', period: 'month', maxCostUsd: 55 }) }),
  'DELETE /v1/cost/budgets/:id': w({ params: { id: (f) => f.budget } }),
  'GET /v1/review-notices': w(),
  'PUT /v1/review-notices': w({ body: () => ({ enabled: false }) }),
  'POST /v1/review-notices/test': w({ reads: true }),

  // ---- the console: this machine ----
  'GET /api/ai': local('which builder this machine uses'),
  'PUT /api/ai/settings': local('the AI key of this machine'),
  'GET /api/ai/run-with': w({ same: 'both workspaces have the same workflow live under the same name' }),
  'PUT /api/ai/run-with': w({ body: () => ({ model: null }) }),
  'GET /api/ai/free': local('the AI programs of this machine'),
  'PUT /api/ai/free': local('the AI key of this machine'),
  'PUT /api/ai/last': local('the builder last used on this machine'),
  'POST /api/ai/test': local('tries the builder of this machine'),
  'GET /api/database': local('the database of this machine'),
  'POST /api/database/test': local('the database of this machine'),
  'PUT /api/database': local('the database of this machine'),
  'DELETE /api/database': local('the database of this machine'),
  'GET /api/licence': local('the licence of this machine'),
  'POST /api/licence': local('the licence of this machine'),
  'POST /api/licence/check': local('the licence of this machine'),
  'DELETE /api/licence': local('the licence of this machine'),
  'GET /api/report': local('closed here, as no licence is sold; licence.test.ts checks that it holds one workspace only'),
  'GET /api/vault': local('how secrets are stored on this machine, and how many; no names'),
  'GET /api/projects': local(projects),
  'POST /api/projects/inspect': local(projects),
  'POST /api/projects': local(projects),
  'POST /api/projects/open': local(projects),
  'POST /api/projects/close': local(projects),
  'POST /api/projects/forget': local(projects),
  'GET /api/projects/current': local(projects),
  'POST /api/projects/current/commit': local(projects),
  'GET /api/projects/github': local(projects),
  'POST /api/projects/current/github/plan': local(projects),
  'POST /api/projects/current/github': local(projects),
  'POST /api/projects/current/push': local(projects),
  'POST /api/projects/current/open-folder': local(projects),
  'POST /api/projects/current/open-claude': local(projects),
  'POST /api/projects/current/open-codex': local(projects),
  'GET /api/projects/current/runs': local(projects),

  // ---- the console: one workspace ----
  'GET /api/about': w(),
  'GET /api/ai/phase-usage/:client': w({ params: { client: () => 'acme' } }),
  'POST /api/clients/:name/continue': w({ params: client, body: () => ({}), control: [201] }),
  'GET /api/interviews': w(),
  'POST /api/interviews': w({ body: () => ({ client: 'Another', provider: 'scripted', text: 'We answer support emails.' }) , reads: true, control: [200] }),
  'GET /api/interviews/:id': w({ params: iv }),
  'GET /api/interviews/:id/progress': w({ params: iv }),
  'POST /api/interviews/:id/turn': w({ params: iv, body: () => ({ provider: 'scripted', text: 'more' }) }),
  'POST /api/interviews/:id/fix': w({ params: iv, body: () => ({ provider: 'scripted' }), control: [200, 400, 409], reads: true }),
  'POST /api/interviews/:id/generate': w({ params: iv }),
  'GET /api/interviews/:id/changes': w({ params: iv }),
  'PUT /api/interviews/:id/lock': w({ params: iv, body: () => ({ node: 'triage', locked: true }), control: [200, 400, 409], reads: true }),
  'DELETE /api/interviews/:id': w({ params: iv }),
  'GET /api/clients': w({ same: 'both folders have the same name and workflow; their files are checked by the /api/clients/:name routes' }),
  'GET /api/clients/:name': w({ params: client }),
  'GET /api/clients/:name/export': w({ params: client, control: [200, 409] }),
  'GET /api/clients/:name/files': w({ params: client }),
  'GET /api/workflows/:name/folder': w({ params: wf, same: 'only the name of the folder, which is the same in both; code-tab.test.ts checks that a folder of the other is not found' }),
  'POST /api/workflows/:name/folder': w({ params: { name: () => 'no-such-workflow' }, control: [404], reads: true }),
  'POST /api/workflows/:name/example': w({ params: { name: () => 'no-such-workflow' }, control: [404], reads: true }),
  'POST /api/workflows/:name/assistants': w({ params: wf, reads: true, same: 'the seeded workflow came from a blueprint with no assistant, so there is none to make or to wait for' }),
  'GET /api/clients/:name/file': w({ params: client, query: () => 'path=notes.md' }),
  'PUT /api/clients/:name/file': w({ params: client, body: () => ({ path: 'no-such-file.md', content: 'x', hash: 'x' }), control: [404], reads: true }),
  'GET /api/clients/:name/changes': w({ params: client }),
  'POST /api/clients/:name/steps/:id/copy': w({ params: { ...client, id: () => 'no-such-step' }, control: [404], reads: true }),
  // refused without a connection from this computer, which a test call has not got, so nothing is opened
  'POST /api/clients/:name/open': w({ params: client, body: () => ({ program: 'folder' }), control: [403], reads: true }),
  'POST /api/clients/:name/check': w({ params: client, reads: true }),
  'GET /api/clients/:name/tables': w({ params: client }),
  'PUT /api/clients/:name/tables': w({ params: client, body: () => ({ content: 'tables: {}\n' }) }),
  'POST /api/clients/:name/tables/apply': w({ params: client, body: () => ({ hash: 'none' }), control: [200, 400, 409], reads: true }),
  // the folder of the fixtures has neither knowledge.yaml nor assistants.yaml, so nothing is made
  'POST /api/clients/:name/documents-chat': w({ params: client, reads: true }),
  'GET /api/clients/:name/rebuild-check': w({ params: client }),
  'POST /api/clients/:name/remove': w({ params: client, body: () => ({}), reads: true }),
  'POST /api/clients/:name/edit': w({ params: client, body: (f) => ({ edit: { op: 'set-model', id: f.box, model: 'fake-reader' } }) }),
  'POST /api/clients/:name/builds': w({ params: client, body: () => ({ provider: 'scripted', boxes: ['no-such-box'] }), control: [400], reads: true }),
  'GET /api/builds/:id': w({ params: build }),
  'POST /api/builds/:id/review': w({ params: build, body: () => ({ provider: 'scripted' }), control: [409], reads: true }),
  'POST /api/builds/:id/accept': w({ params: build, body: () => ({}), control: [200, 409], reads: true }),
  'POST /api/builds/:id/reject': w({ params: build, control: [200, 409], reads: true }),
  'POST /api/clients/:name/deploy': w({ params: client, body: () => ({}) }),
  'GET /api/clients/:name/samples': w({ params: client }),
  'POST /api/clients/:name/run': w({ params: client, body: () => ({ input: {} }), control: [202, 400] }),
  'POST /api/clients/:name/add-samples': w({ params: client, reads: true }),
  'POST /api/clients/:name/cases': w({ params: client, body: () => ({ name: 'added', input: { n: 1 } }) }),
  'GET /api/clients/:name/cases/:index': w({ params: { ...client, index: (f) => f.folderCase } }),
  'PUT /api/clients/:name/cases/:index': w({ params: { ...client, index: () => '0' }, body: () => ({ was: 'no such case', name: 'x' }), control: [409], reads: true }),
  'DELETE /api/clients/:name/cases/:index': w({ params: { ...client, index: () => '0' }, control: [409], reads: true }),
  'GET /api/workflows/:name/samples': w({ params: wf }),
  'POST /api/workflows/:name/test-run': w({ params: wf, body: () => ({}) }),
  'GET /api/workflows/:name/playground': w({ params: wf }),
  // a workflow with a version is left as it is
  'POST /api/workflows/:name/playground/draft': w({ params: wf, reads: true }),
  'GET /api/workflows/:name/playground/tries': w({ params: wf, same: 'nothing has been tried yet when it is read' }),
  'POST /api/workflows/:name/playground/run': w({ params: wf, body: (f) => ({ run: f.run }) }),
  'POST /api/workflows/:name/playground/keep': w({ params: wf, body: (f) => ({ bundleId: f.bundle, models: { [f.box]: 'fake-fast' } }) }),
  'GET /api/runs/:id/outcome': w({ params: run }),
  'GET /api/runs/:id/repeat-score': w({ params: run }),
  'PUT /api/connections/:name': w({ params: conn, body: () => ({ kind: 'rest', values: { baseUrl: 'http://127.0.0.1:9/typed', authType: 'none' } }) }),
  'PUT /api/connections/:name/secret': w({ params: conn, body: () => ({ secret: { token: 'x' } }), control: [200, 400], reads: true }),
  'DELETE /api/connections/:name/secret': w({ params: conn, reads: true }),
  // after the calls above, which need the connection. 409 when a live workflow of the workspace uses it
  'DELETE /v1/connections/:name': w({ params: conn, control: [200, 409], reads: true }),
  'GET /api/runs/:id/prompts': w({ params: run }),
  'GET /api/runs/:id/case-boxes': w({ params: run }),
  'POST /api/runs/:id/boxes/:node/case': w({ params: { ...run, node: (f) => f.box }, body: () => ({}), control: [200, 201, 409], reads: true }),
  'POST /api/clients/:name/boxes/:box/cases/run': w({ params: { ...client, box: () => 'triage' }, control: [200, 409], reads: true }),
  'GET /api/runs/:id/box/:node': w({ params: { ...run, node: (f) => f.box } }),
  'POST /api/runs/:id/rerun-box': w({ params: run, body: (f) => ({ nodeId: f.box, model: 'fake-fast' }) }),
  'POST /api/runs/:id/rerun-box/estimate': w({ params: run, body: (f) => ({ nodeId: f.box }), reads: true }),
  'GET /api/workflows/:name/graph': w({ params: wf }),
  'GET /api/components/source': w({ query: () => 'name=code/own-box' }),
  'PUT /api/components/source': w({ body: () => ({ name: 'code/own-box', content: 'export default {}\n' }), control: [200, 400], reads: true }),

  // ---- judges for open texts ----
  'GET /v1/judges/:id/verdicts': w({ params: judge, same: 'no verdict without a model call' }),
  'GET /v1/judges/:id/people': w({ params: judge, same: 'nobody has marked a run of the judge' }),
  'POST /v1/judges/:id/versions/:version/use': w({ params: { ...judge, version: () => '1' }, body: () => ({}), reads: true }),
  'POST /v1/judges/:id/compare-versions': w({ params: judge, body: () => ({}), control: [200, 400], reads: true }),
  'POST /v1/judges/:id/compare-runs': w({ params: judge, body: (f) => ({ runA: f.run, runB: f.liveRun }), control: [400], reads: true }),
}
