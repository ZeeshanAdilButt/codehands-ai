import type { Hono, Context } from 'hono'
import { getCookie } from 'hono/cookie'
import { KEY_PREFIX, PERMISSIONS, can, isAgencyRole, isRole, higherRole, safeEqual, type AccountService, type ApiKey, type Membership, type Role } from '@ap/services'
import { HttpError, type Caller, type Env, type KeyCaller } from './context.ts'
import { ROUTES, isKeyGate } from './permissions.ts'

export const SESSION_COOKIE = 'jiffy_session'

/** The record of a key for other products (`chk_...`) when it is good, else nothing. */
export type KeyCheck = (key: string) => Promise<ApiKey | undefined>

export interface AuthOptions {
  /** Shared key for machines (AP_API_KEY). It acts as a client-staff member unless the caller names a role in `x-role`. */
  apiKey?: string
  /** Origins a browser may call from with the session cookie. The API's own origin is always allowed. */
  trustedOrigins?: string[]
  /** Whether this is the token of that workspace's webhook source (`jfw_...`). It opens that one source and nothing else. */
  sourceToken?: (tenantId: string, source: string, token: string) => Promise<boolean>
  /** Checks a key for other products. Without one (and without `acceptKeys`), no key opens anything. */
  key?: KeyCheck
}

/** One answer for a key route, whatever was wrong: no key, a session, the shared API key, or a key that is unknown, revoked or expired. */
export const KEY_REFUSED = 'send a key made for other products that is still valid: Authorization: Bearer chk_...'

const keyChecks = new WeakMap<object, KeyCheck>()
/** Tells the guard of this app how to check a key for other products. The key routes call it when they are mounted. */
export function acceptKeys(app: object, check: KeyCheck): void {
  keyChecks.set(app, check)
}

const LEGACY_ROLES: Record<string, Role> = { owner: 'agency-owner' }
/** Tenant ids end up in storage keys and row-level security settings: plain, short, no slashes or dots (review finding). */
export const TENANT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS'])

/** Reads a token from `Authorization: Bearer`, else from the session cookie. */
function tokenOf(c: Context<Env>): { bearer?: string; cookie?: string } {
  const h = c.req.header('authorization')
  const bearer = h && /^Bearer\s+/i.test(h) ? h.replace(/^Bearer\s+/i, '').trim() : undefined
  return { bearer, cookie: getCookie(c, SESSION_COOKIE) }
}

export const servicePrincipalMembership = (role: Role): Membership => ({ id: 'service', role, tenantId: null })

/** All a guest may call: what the client view reads, who am I, and leaving. A new route is closed to guests until it is named here. */
export const GUEST_MAY = new Set([
  'GET /v1/auth/me', 'POST /v1/auth/logout', 'GET /v1/workspaces',
  'GET /v1/client/overview', 'GET /v1/client/runs', 'GET /v1/client/runs/:id', 'GET /v1/client/costs',
  'GET /v1/reviews', 'GET /v1/reviews/:id',
])

/**
 * The guard in front of every /v1 route: who is calling, which workspace, and may they do this.
 * Order: find the route's gate, authenticate, choose the workspace, check the permission. The handlers behind it
 * do not look at roles; they only narrow lists for routes that span workspaces.
 */
export function installAuth(app: Hono<Env>, accounts: AccountService, o: AuthOptions = {}) {
  const guard = async (c: Context<Env>, next: () => Promise<void>) => {
    if (c.req.method === 'OPTIONS') return next()
    // the route whose handler runs, the first one registered: not the guards (method ALL) and not a catch-all such as the console's static files
    const route = c.req.matchedRoutes.find((r) => r.method !== 'ALL' && !r.path.includes('*'))
    if (!route) return next() // nothing matches: the router answers 404
    const gate = ROUTES[`${c.req.method} ${route.path}`]
    if (!gate) throw new HttpError(503, `route ${c.req.method} ${route.path} has no permission entry; refusing to serve it`)
    if (gate === 'public') return next()

    const { bearer, cookie } = tokenOf(c)
    if (isKeyGate(gate)) {
      // a route for other products: the key made for them and nothing else. A cookie is not read, and the workspace is
      // the one in the key, so an x-tenant-id header changes nothing.
      const check = o.key ?? keyChecks.get(app)
      const key = bearer?.startsWith(KEY_PREFIX) && check ? await check(bearer) : undefined
      const workspace = key && (await accounts.workspace(key.tenantId))
      if (!key || !workspace) throw new HttpError(401, KEY_REFUSED)
      if (workspace.status !== 'active') throw new HttpError(403, 'this workspace is suspended')
      if (!key.scopes.includes(gate.key)) throw new HttpError(403, `this key does not have the scope ${gate.key}`)
      // the least role and no seat: should a handler look at roles after all, a key has none to show
      const caller: KeyCaller = { kind: 'key', role: 'client-staff', memberships: [], id: key.id, scopes: key.scopes, customer: key.customer, view: key.view, assistants: key.assistants, bases: key.bases }
      c.set('caller', caller)
      c.set('role', caller.role)
      c.set('actor', `key:${key.id}`)
      c.set('tenant', key.tenantId)
      c.set('allowPrompts', false)
      return next()
    }
    // on every other route such a key is refused as it is, also when a session cookie comes with it
    if (bearer?.startsWith(KEY_PREFIX) && !(o.apiKey && safeEqual(bearer, o.apiKey))) throw new HttpError(401, 'a key for other products (chk_...) opens only the routes made for them, under /v1/x')
    if (bearer?.startsWith('jfw_') &&`${c.req.method} ${route.path}` === 'POST /v1/ingress/:source') {
      const tenant = c.req.header('x-tenant-id')?.trim() ?? ''
      let source = c.req.path.slice(c.req.path.lastIndexOf('/') + 1)
      try {
        source = decodeURIComponent(source)
      } catch {
        // not an escaped name: it is looked up as written, and is not found
      }
      if (!TENANT_ID.test(tenant) || !(await o.sourceToken?.(tenant, source, bearer))) throw new HttpError(401, 'this token does not open that source of that workspace')
      c.set('caller', { kind: 'service', role: 'client-staff', memberships: [] })
      c.set('role', 'client-staff')
      c.set('actor', `webhook:${source}`)
      c.set('tenant', tenant)
      return next()
    }
    let caller: Caller | undefined
    if (bearer && o.apiKey && safeEqual(bearer, o.apiKey)) {
      const asked = c.req.header('x-role')
      // no header means the least powerful role, never the most powerful one (review finding)
      const role = asked === undefined ? 'client-staff' : (LEGACY_ROLES[asked] ?? (isRole(asked) ? asked : undefined))
      if (!role) throw new HttpError(400, 'x-role must be agency-owner, agency-builder, client-admin or client-staff')
      caller = { kind: 'service', role, memberships: [servicePrincipalMembership(role)] }
    } else {
      const token = bearer?.startsWith('jfs_') ? bearer : cookie
      const user = token ? await accounts.authenticate(token) : undefined
      if (!user || !token) throw new HttpError(401, 'sign in first, or send the API key')
      // a browser cookie must come from our own pages
      if (!bearer && !SAFE.has(c.req.method)) {
        const origin = c.req.header('origin')
        if (origin && origin !== new URL(c.req.url).origin && !(o.trustedOrigins ?? []).includes(origin)) throw new HttpError(403, 'this origin may not use the session cookie')
      }
      caller = { kind: 'user', role: user.memberships.map((m) => m.role).reduce((a, b) => higherRole(a, b), 'client-staff' as Role), memberships: user.memberships, user, token }
    }

    // the guest account is shared by everyone who looks around: no writes, and nothing about the account itself
    if (caller.user?.guest && !GUEST_MAY.has(`${c.req.method} ${route.path}`)) throw new HttpError(403, 'a guest can look around but not change anything: sign in with your own account for this')

    if (gate === 'session') {
      c.set('caller', caller)
      c.set('role', caller.role)
      c.set('actor', actorName(c, caller))
      c.set('tenant', '')
      return next()
    }

    const header = c.req.header('x-tenant-id')?.trim()
    if (header && !TENANT_ID.test(header)) throw new HttpError(400, 'x-tenant-id may have letters, digits, - and _ only, up to 63 characters')
    let tenant = ''
    let role = caller.role
    let allowPrompts = true

    if (caller.kind === 'user' && !gate.tenantless) {
      const agency = caller.memberships.filter((m) => isAgencyRole(m.role)).sort((a, b) => (a.role === 'agency-owner' ? -1 : b.role === 'agency-owner' ? 1 : 0))[0]
      const clients = caller.memberships.filter((m) => m.tenantId)
      let seat: Membership | undefined
      if (!header) {
        if (!agency && clients.length === 1) seat = clients[0]
        else throw new HttpError(400, 'x-tenant-id header is required')
      } else if (agency) {
        seat = agency
        if (!(await accounts.workspace(header))) throw new HttpError(404, `workspace ${header} not found`)
      } else {
        seat = clients.find((m) => m.tenantId === header)
        if (!seat) throw new HttpError(403, 'you do not have access to this workspace')
      }
      tenant = seat.tenantId ?? header!
      role = seat.role
      if (seat.workspace) {
        if (seat.workspace.status !== 'active') throw new HttpError(403, 'this workspace is suspended')
        allowPrompts = seat.workspace.allowPrompts
      }
    } else if (!gate.tenantless) {
      if (!header) throw new HttpError(400, 'x-tenant-id header is required')
      if (!(await accounts.workspace(header))) throw new HttpError(404, `tenant "${header}" does not exist`)
      tenant = header
    } else {
      tenant = header ?? ''
    }

    const roles = gate.tenantless ? caller.memberships.map((m) => m.role) : [role]
    if (!roles.some((r) => can(r, gate.perm, { allowPrompts }))) {
      throw new HttpError(403, `this needs one of: ${(PERMISSIONS[gate.perm] as readonly string[]).join(', ')}${gate.perm.startsWith('prompts.') ? ' (a client admin only when the workspace allows prompts)' : ''}`)
    }
    if (gate.tenantless) role = roles.find((r) => can(r, gate.perm, { allowPrompts })) ?? role
    caller.role = role
    c.set('caller', caller)
    c.set('tenant', tenant)
    c.set('role', role)
    c.set('allowPrompts', allowPrompts)
    c.set('actor', actorName(c, caller))
    return next()
  }
  // the API, and the console's own routes under /api when an app mounts them (apps/console)
  app.use('/v1/*', guard)
  app.use('/api/*', guard)
}

function actorName(c: Context<Env>, caller: Caller): string {
  if (caller.kind === 'user') return caller.user!.email
  return c.req.header('x-actor') ?? caller.role
}
