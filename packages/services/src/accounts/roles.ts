export const ROLES = ['agency-owner', 'agency-builder', 'client-admin', 'client-staff'] as const
export type Role = (typeof ROLES)[number]

export const isAgencyRole = (r: Role): boolean => r === 'agency-owner' || r === 'agency-builder'
export const isRole = (v: unknown): v is Role => typeof v === 'string' && (ROLES as readonly string[]).includes(v)

const ALL: readonly Role[] = ['agency-owner', 'agency-builder', 'client-admin', 'client-staff']
const ADMINS: readonly Role[] = ['agency-owner', 'agency-builder', 'client-admin']
const AGENCY: readonly Role[] = ['agency-owner', 'agency-builder']
const OWNER: readonly Role[] = ['agency-owner']

/** Everything a person may be allowed to do. Route handlers never test roles, they test one of these. */
export const PERMISSIONS = {
  // everyone with a seat in the workspace
  'status.read': ALL,
  'review.read': ALL,
  'review.answer': ALL,
  'run.start': ALL,
  'memory.propose': ALL,
  'workspace.read': ALL,
  // client admin and the agency
  'run.cancel': ADMINS,
  'run.replay': ADMINS,
  'tests.read': ADMINS,
  'tests.mark': ADMINS,
  'tests.score': ADMINS,
  'memory.read': ADMINS,
  'memory.decide': ADMINS,
  'audit.read': ADMINS,
  'members.manage': ['agency-owner', 'client-admin'],
  // quality: judges, alerts, schedules and cost, for client admins and the agency
  'quality.read': ADMINS,
  'quality.write': ADMINS,
  // prompts: the agency always, a client admin only when the workspace allows it (see `can`)
  'prompts.read': ADMINS,
  'prompts.write': ADMINS,
  // the agency
  'platform.read': AGENCY,
  'build.write': AGENCY,
  'workflow.remove': OWNER,
  'connections.write': AGENCY,
  // the console's Ask AI builder: interviews, client folders, Build it, sample runs
  'builder.use': AGENCY,
  'ingress.webhook': AGENCY,
  // the agency owner
  'live.promote': OWNER,
  'recording.write': OWNER,
  'models.write': OWNER,
  'budgets.write': OWNER,
  'retention.purge': OWNER,
  'alerts.write': OWNER,
  // which AI is used, and the saved API key
  'ai.configure': OWNER,
  // which database the console runs on, and its saved connection string
  'database.configure': OWNER,
  'licence.configure': OWNER,
  // running the SQL that makes or widens a workspace's own data tables
  'tables.apply': OWNER,
  // starting a program (Explorer, an editor, a coding assistant) on the computer the console runs on
  'programs.open': OWNER,
  'schedules.tick': OWNER,
  'workspace.admin': OWNER,
  'users.admin': OWNER,
} as const satisfies Record<string, readonly Role[]>

export type Permission = keyof typeof PERMISSIONS

/** Permissions a client admin only holds when the workspace allows prompts to be seen and edited. */
const NEEDS_PROMPTS_FLAG = new Set<Permission>(['prompts.read', 'prompts.write'])

export function can(role: Role, perm: Permission, ctx: { allowPrompts?: boolean } = {}): boolean {
  if (!(PERMISSIONS[perm] as readonly Role[]).includes(role)) return false
  if (role === 'client-admin' && NEEDS_PROMPTS_FLAG.has(perm)) return ctx.allowPrompts === true
  return true
}

/** Who may invite whom. An agency owner invites anyone anywhere. A client admin invites into their own workspace, client roles only. */
export function canGrant(by: { role: Role; tenantId: string | null }, role: Role, tenantId: string | null): boolean {
  if (by.role === 'agency-owner') return true
  if (by.role === 'client-admin') return (role === 'client-admin' || role === 'client-staff') && tenantId !== null && tenantId === by.tenantId
  return false
}

const RANK: Record<Role, number> = { 'agency-owner': 4, 'agency-builder': 3, 'client-admin': 2, 'client-staff': 1 }
export const higherRole = (a: Role, b: Role): Role => (RANK[a] >= RANK[b] ? a : b)
