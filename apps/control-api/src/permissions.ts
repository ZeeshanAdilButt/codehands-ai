import type { KeyScope, Permission } from '@ap/services'
import { ASSISTANT_GATES } from './gates/assistants.ts'
import { EXTERNAL_GATES } from './gates/external.ts'
import { KEY_GATES } from './gates/keys.ts'
import { KNOWLEDGE_GATES } from './gates/knowledge.ts'

/**
 * What each route needs. The guard in `auth.ts` reads this table before any handler runs, and a route with no
 * entry is refused (fail closed). A test walks every registered route and fails if one is missing, so a new
 * route cannot ship without a decision.
 *
 * - `public`: no sign-in (sign-in itself, reset, invitation pages, OAuth).
 * - `session`: any signed-in person, no workspace needed (who am I, my sessions, change my password).
 * - a permission: the role in the chosen workspace must hold it (see packages/services/src/accounts/roles.ts).
 *   `tenantless` marks routes that work across workspaces (lists of workspaces, members, invitations); their
 *   handlers narrow the answer to what the person may see.
 * - `{ key: scope }`: a route for other products (all under /v1/x). Only a key made for them (`chk_...`) that holds
 *   the scope opens it: no session, no cookie and not the shared API key. The workspace comes from the key.
 */
export type Gate = 'public' | 'session' | { perm: Permission; tenantless?: boolean } | KeyGate

/** `perm` and `tenantless` are named so that code which reads them off any gate still compiles; a key gate never has them. */
export type KeyGate = { key: KeyScope; perm?: undefined; tenantless?: undefined }

export const isKeyGate = (g: Gate | undefined): g is KeyGate => typeof g === 'object' && 'key' in g && g.key !== undefined

// the caller of a key route, for the handlers behind such a gate
export { keyOf, type KeyCaller } from './context.ts'

const P = (perm: Permission, tenantless = false): Gate => ({ perm, tenantless })

/** An app that mounts its own routes (the console) adds their gates here before it creates the app. */
export function registerRoutes(extra: Record<string, Gate>): void {
  for (const [k, g] of Object.entries(extra)) {
    // the same entry again is fine (an app may be created twice in one process, as tests do)
    if (ROUTES[k] && JSON.stringify(ROUTES[k]) !== JSON.stringify(g)) throw new Error(`route ${k} already has a different permission entry`)
    ROUTES[k] = g
  }
}

export const ROUTES: Record<string, Gate> = {
  // checked by its own token (AP_METRICS_TOKEN), and absent without one
  'GET /metrics': 'public',
  // answering a review from a signed email link: the handler checks the signature and the person
  // Slack buttons: the handler checks the workspace's signing secret and the person
  'POST /hooks/slack/:tenantId': 'public',
  'GET /hr/:token': 'public',
  'POST /hr/:token': 'public',
  // ---- sign-in and accounts ----
  'GET /v1/auth/status': 'public',
  'POST /v1/auth/setup': 'public',
  'POST /v1/auth/login': 'public',
  'POST /v1/auth/guest': 'public',
  'POST /v1/auth/password-reset/request': 'public',
  'POST /v1/auth/password-reset/confirm': 'public',
  'GET /v1/auth/invitations/:token': 'public',
  'POST /v1/auth/invitations/:token/accept': 'public',
  'GET /v1/auth/oauth/:provider/start': 'public',
  'GET /v1/auth/oauth/:provider/callback': 'public',
  'GET /v1/oauth/google/email/start': P('connections.write'),
  'GET /v1/oauth/google/email/callback': 'public',
  'POST /v1/ingress/slack/:tenantId/:source': 'public',
  'GET /v1/auth/two-factor/challenge': 'public',
  'POST /v1/auth/two-factor/verify': 'public',
  'POST /v1/auth/two-factor/enroll/start': 'public',
  'POST /v1/auth/two-factor/enroll/confirm': 'public',
  'GET /v1/auth/two-factor': 'session',
  'POST /v1/auth/two-factor/start': 'session',
  'POST /v1/auth/two-factor/confirm': 'session',
  'POST /v1/auth/two-factor/disable': 'session',
  'POST /v1/auth/two-factor/recovery-codes': 'session',
  'POST /v1/auth/logout': 'session',
  'GET /v1/auth/me': 'session',
  'POST /v1/auth/password': 'session',
  'GET /v1/auth/sessions': 'session',
  'DELETE /v1/auth/sessions/:id': 'session',
  'POST /v1/auth/sessions/end-others': 'session',

  // ---- workspaces, members, invitations ----
  'GET /v1/workspaces': P('workspace.read', true),
  'POST /v1/workspaces': P('workspace.admin', true),
  'PATCH /v1/workspaces/:id': P('workspace.admin', true),
  'GET /v1/members': P('members.manage', true),
  'PUT /v1/members/:id': P('members.manage', true),
  'DELETE /v1/members/:id': P('members.manage', true),
  'GET /v1/invitations': P('members.manage', true),
  'POST /v1/invitations': P('members.manage', true),
  'DELETE /v1/invitations/:id': P('members.manage', true),
  'GET /v1/users': P('users.admin', true),
  'POST /v1/users/:id/disable': P('users.admin', true),
  'POST /v1/users/:id/enable': P('users.admin', true),
  'POST /v1/users/:id/reset-link': P('users.admin', true),
  'POST /v1/users/:id/two-factor/reset': P('users.admin', true),
  'GET /v1/outbox': P('users.admin', true),
  'GET /v1/account-events': P('users.admin', true),
  'GET /v1/security/two-factor': P('users.admin', true),
  'PUT /v1/security/two-factor': P('users.admin', true),

  // ---- the client's own view ----
  'GET /v1/client/overview': P('status.read'),
  'GET /v1/client/runs': P('status.read'),
  'GET /v1/client/runs/:id': P('status.read'),
  'GET /v1/client/costs': P('status.read'),

  // ---- review and runs people may start ----
  'GET /v1/reviews': P('review.read'),
  'GET /v1/reviews/history': P('review.read'),
  'GET /v1/reviews/:id': P('review.read'),
  'GET /v1/feedback': P('memory.read'),
  'POST /v1/reviews/:id/answer': P('review.answer'),
  'POST /v1/workflows/:name/runs': P('run.start'),
  'POST /v1/memories': P('memory.propose'),

  // ---- client admin and the agency ----
  'POST /v1/runs/:id/cancel': P('run.cancel'),
  'POST /v1/runs/:id/practice': P('build.write'),
  'POST /v1/runs/:id/replay': P('run.replay'),
  'GET /v1/workflows/:name/tests': P('tests.read'),
  'GET /v1/workflows/:name/test-matrix': P('tests.read'),
  'GET /v1/workflows/:name/test-compare': P('tests.read'),
  'GET /v1/bundles/:id/test-results': P('tests.read'),
  'POST /v1/runs/:id/mark-correct': P('tests.mark'),
  'POST /v1/workflows/:name/tests': P('tests.mark'),
  'POST /v1/workflows/:name/tests/import': P('tests.mark'),
  'GET /v1/workflows/:name/tests/export': P('tests.read'),
  'PATCH /v1/tests/:id': P('tests.mark'),
  'DELETE /v1/tests/:id': P('tests.mark'),
  'GET /v1/workflows/:name/test-rules': P('tests.read'),
  'PUT /v1/workflows/:name/test-rules': P('tests.mark'),
  'POST /v1/workflows/:name/bundles/:bundleId/score': P('tests.score'),
  'GET /v1/memories': P('memory.read'),
  'POST /v1/memories/:id/approve': P('memory.decide'),
  'POST /v1/memories/:id/reject': P('memory.decide'),
  'POST /v1/memories/:id/retire': P('memory.decide'),
  'POST /v1/memories/:id/widen': P('memory.decide'),
  'GET /v1/memory-suggestions': P('memory.read'),
  'POST /v1/memory-suggestions': P('memory.decide'),
  'GET /v1/audit': P('audit.read'),
  'GET /v1/prompts': P('prompts.read'),
  'GET /v1/prompts/:key': P('prompts.read'),
  'GET /v1/prompts/:key/metrics': P('prompts.read'),
  'GET /v1/prompt-metrics': P('prompts.read'),
  'POST /v1/prompts/:key/versions': P('prompts.write'),
  'PUT /v1/prompts/:key/labels/:label': P('prompts.write'),
  'PUT /v1/prompts/:key/layers/:customer': P('prompts.write'),
  // the text a customer has of their own: a draft until it is made live, then in use by the next run
  'GET /v1/customer-texts': P('prompts.read'),
  'GET /v1/prompts/:key/customers': P('prompts.read'),
  'GET /v1/prompts/:key/customer-metrics': P('prompts.read'),
  'POST /v1/prompts/:key/customers/:customer/versions': P('prompts.write'),
  'PUT /v1/prompts/:key/customers/:customer/labels/:label': P('prompts.write'),
  'POST /v1/prompts/:key/preview': P('prompts.read'),
  'GET /v1/prompt-use': P('platform.read'),
  // the customers of a client: how a message is recognised, their values and their own workflows
  'GET /v1/customers': P('platform.read'),
  'GET /v1/customers/:id': P('platform.read'),
  'POST /v1/customers': P('build.write'),
  'PATCH /v1/customers/:id': P('build.write'),
  'POST /v1/customers/:id/archive': P('build.write'),
  'POST /v1/customers/:id/restore': P('build.write'),
  'POST /v1/customers/:id/match-test': P('platform.read'),
  // the documents of a workspace that its workflows answer from
  'GET /v1/knowledge': P('platform.read'),
  'POST /v1/knowledge': P('build.write'),
  'GET /v1/knowledge/:base': P('platform.read'),
  'PATCH /v1/knowledge/:base': P('build.write'),
  'DELETE /v1/knowledge/:base': P('build.write'),
  'POST /v1/knowledge/:base/documents': P('build.write'),
  'GET /v1/knowledge/:base/documents/:id': P('platform.read'),
  'POST /v1/knowledge/:base/documents/:id/preview': P('platform.read'),
  'PATCH /v1/knowledge/:base/documents/:id': P('build.write'),
  'DELETE /v1/knowledge/:base/documents/:id': P('build.write'),
  'POST /v1/knowledge/:base/vectors': P('build.write'),
  // a search or a comparison by meaning asks the embedding model, which costs a little
  'POST /v1/knowledge/:base/search': P('build.write'),
  'GET /v1/knowledge/:base/questions': P('platform.read'),
  'POST /v1/knowledge/:base/questions': P('build.write'),
  'DELETE /v1/knowledge/:base/questions/:id': P('build.write'),
  'POST /v1/knowledge/:base/compare': P('build.write'),
  'POST /v1/knowledge/:base/context': P('build.write'),

  // ---- the agency: code, wiring, raw runs ----
  'GET /v1/components': P('platform.read'),
  'GET /v1/workflows': P('platform.read'),
  'GET /v1/workflows/:name': P('platform.read'),
  'GET /v1/workflows/:name/graph': P('platform.read'),
  'GET /v1/workflows/:name/needs-code': P('platform.read'),
  'GET /v1/workflows/:name/boxes/:nodeId/runs': P('platform.read'),
  'GET /v1/workflows/:name/compare': P('platform.read'),
  'GET /v1/components/:folder/:name/usage': P('platform.read'),
  'GET /v1/sources': P('platform.read'),
  'GET /v1/blueprints': P('platform.read'),
  'GET /v1/blueprints/:name': P('platform.read'),
  'GET /v1/workflows/:name/deployments': P('platform.read'),
  'GET /v1/workflows/:name/deployments/:id/files': P('platform.read'),
  'GET /v1/runs': P('platform.read'),
  'GET /v1/run-list': P('platform.read'),
  'GET /v1/runs/:id': P('platform.read'),
  'GET /v1/runs/:id/events': P('platform.read'),
  'GET /v1/runs/:id/stream': P('platform.read'),
  'GET /v1/runs/:id/trace': P('platform.read'),
  'GET /v1/runs/:id/steps/:node': P('platform.read'),
  'GET /v1/runs/:id/document': P('platform.read'),
  // the tables behind the workflows, and what one run read and wrote
  'GET /v1/runs/:id/data': P('platform.read'),
  'GET /v1/data': P('platform.read'),
  'GET /v1/data/rows': P('platform.read'),
  'GET /v1/connections': P('platform.read'),
  'GET /v1/mcp-sources': P('platform.read'),
  'PUT /v1/mcp-sources/:name': P('connections.write'),
  'DELETE /v1/mcp-sources/:name': P('connections.write'),
  'GET /v1/models': P('platform.read'),
  'GET /v1/monitoring/alerts': P('platform.read'),
  'GET /v1/monitoring/:workflow': P('platform.read'),
  'GET /v1/monitoring/:workflow/compare': P('platform.read'),
  'GET /v1/budgets': P('platform.read'),
  'GET /v1/queue': P('platform.read'),
  'POST /v1/workflows/validate': P('build.write'),
  'POST /v1/workflows/:name/bundles': P('build.write'),
  'POST /v1/workflows/:name/labels': P('build.write'),
  'PUT /v1/connections/:name': P('connections.write'),
  'POST /v1/connections/:name/test': P('connections.write'),
  'PUT /v1/connections/:name/setup': P('connections.write'),
  'PUT /v1/connections/:name/secret': P('connections.write'),
  'DELETE /v1/connections/:name/secret': P('connections.write'),
  'DELETE /v1/connections/:name': P('connections.write'),
  'DELETE /v1/sources/:name': P('connections.write'),
  'GET /v1/vault': P('connections.write'),
  'GET /v1/features': P('platform.read', true),
  'GET /v1/connector-library': P('platform.read'),
  'PUT /v1/sources/:name': P('connections.write'),
  'PATCH /v1/sources/:name': P('connections.write'),
  'POST /v1/sources/:name/token': P('connections.write'),
  'DELETE /v1/sources/:name/token': P('connections.write'),
  'POST /v1/ingress/:source': P('ingress.webhook'),
  'POST /v1/ingress/poll': P('connections.write'),

  // ---- quality, schedules and cost ----
  'GET /v1/judges': P('quality.read'),
  'GET /v1/judges/warnings': P('quality.read'),
  'GET /v1/judges/:id': P('quality.read'),
  'GET /v1/judges/:id/calibrations': P('quality.read'),
  'POST /v1/judges': P('quality.write'),
  'POST /v1/judges/:id/versions': P('quality.write'),
  'POST /v1/judges/:id/grade': P('quality.write'),
  'POST /v1/judges/:id/calibrate': P('quality.write'),
  'GET /v1/runs/:id/human-label': P('review.read'),
  'PUT /v1/runs/:id/human-label': P('review.answer'),
  'POST /v1/workflows/:name/prompt-proposals': P('prompts.write'),
  'GET /v1/prompt-proposals': P('prompts.read'),
  'GET /v1/prompt-proposals/:id': P('prompts.read'),
  'POST /v1/prompt-proposals/:id/approve': P('prompts.write'),
  'POST /v1/prompt-proposals/:id/reject': P('prompts.write'),
  'GET /v1/workflows/:name/failure-clusters': P('quality.read'),
  'GET /v1/alert-rules': P('quality.read'),
  'POST /v1/alert-rules': P('alerts.write'),
  'PUT /v1/alert-rules/:id': P('alerts.write'),
  'DELETE /v1/alert-rules/:id': P('alerts.write'),
  'GET /v1/alerts': P('quality.read'),
  'POST /v1/alerts/evaluate': P('quality.write'),
  'POST /v1/alerts/:id/ack': P('quality.write'),
  'GET /v1/schedules': P('quality.read'),
  'POST /v1/schedules/preview': P('quality.read'),
  'POST /v1/schedules/tick': P('schedules.tick'),
  'POST /v1/schedules': P('quality.write'),
  'GET /v1/schedules/:id': P('quality.read'),
  'PATCH /v1/schedules/:id': P('quality.write'),
  'POST /v1/schedules/:id/pause': P('quality.write'),
  'POST /v1/schedules/:id/resume': P('quality.write'),
  'DELETE /v1/schedules/:id': P('quality.write'),
  'GET /v1/cost/dashboard': P('quality.read'),
  'GET /v1/cost/budgets': P('quality.read'),
  'PUT /v1/cost/budgets': P('budgets.write'),
  'DELETE /v1/cost/budgets/:id': P('budgets.write'),
  'POST /v1/workflows/:name/cost-estimate': P('quality.read'),

  // ---- who is told when a run waits for a person ----
  'GET /v1/review-notices': P('alerts.write'),
  'PUT /v1/review-notices': P('alerts.write'),
  'POST /v1/review-notices/test': P('alerts.write'),

  // ---- the agency owner ----
  'POST /v1/workflows/:name/rollback': P('live.promote'),
  'GET /v1/recording-policy': P('recording.write'),
  'PUT /v1/recording-policy': P('recording.write'),
  'PUT /v1/models/:name': P('models.write'),
  'PUT /v1/budgets/:scope': P('budgets.write'),
  'GET /v1/retention': P('retention.purge'),
  'PUT /v1/retention': P('retention.purge'),
  'POST /v1/retention/purge': P('retention.purge'),

  // ---- documents and chat assistants: each list is in its own file under gates/ ----
  ...KNOWLEDGE_GATES,
  ...ASSISTANT_GATES,
  ...KEY_GATES,
  ...EXTERNAL_GATES,
  // ---- judges for open texts ----
  'POST /v1/judges/:id/versions/:version/use': P('quality.write'),
  'POST /v1/judges/:id/compare-versions': P('quality.write'),
  'POST /v1/judges/:id/compare-runs': P('quality.write'),
  'GET /v1/judges/:id/verdicts': P('quality.read'),
  'GET /v1/judges/:id/people': P('quality.read'),
}
