import { GUEST_ACTOR, GUEST_EMAIL, GUEST_VISIT_MS, GUEST_WORKSPACE, visitorNetwork } from './guest.ts'
import type { Clock, Database, DatabaseRoot, Logger, Mailer, Sealer } from '@ap/ports'
import { AuthError } from './errors.ts'
import { checkPasswordPolicy, DEFAULT_COST, hashPassword, needsRehash, verifyPassword, type ScryptCost } from './password.ts'
import { RateLimiter } from './ratelimit.ts'
import { hashToken, newAccountId, newToken } from './tokens.ts'
import { isAgencyRole, isRole, type Role } from './roles.ts'
import { TwoFactor, type TwoFactorRule } from './two-factor.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

export interface AccountOptions {
  clock?: Clock
  mailer?: Mailer
  /** Where the console lives. Invitation and reset links point here. */
  consoleUrl?: string
  cost?: ScryptCost
  /** A session ends after this long without use. */
  sessionIdleMs?: number
  /** A session ends this long after sign-in whatever happens. */
  sessionAbsoluteMs?: number
  inviteTtlMs?: number
  resetTtlMs?: number
  loginAttempts?: { max: number; windowMs: number }
  /** How long a password reset request takes to answer, for a real email and an unknown one alike. */
  resetAnswerMs?: number
  log?: Logger
  /** Seals two-step secrets. Without one, nobody new can turn two-step sign-in on. */
  sealer?: Sealer
  /** Lets people look around the sample workspace without an account. Off unless asked for. */
  guest?: boolean
}

export interface Workspace {
  id: string
  name: string
  status: 'active' | 'suspended'
  contactEmail: string | null
  allowPrompts: boolean
  createdAt: string
}

export interface Membership {
  id: string
  role: Role
  tenantId: string | null
  workspace?: { id: string; name: string; status: string; allowPrompts: boolean }
}

export interface Principal {
  userId: string
  email: string
  name: string
  /** The public id of the session, safe to show and to revoke by. */
  sessionId: string
  memberships: Membership[]
  /** Someone who looks around without an account. They may read the sample workspace and nothing else. */
  guest?: true
}

export interface SessionStart {
  token: string
  expiresAt: string
  principal: Principal
}

export interface MemberRow {
  membershipId: string
  userId: string
  email: string
  name: string
  status: string
  role: Role
  tenantId: string | null
  workspaceName: string | null
  lastLoginAt: string | null
}

export interface InvitationRow {
  id: string
  email: string
  role: Role
  tenantId: string | null
  workspaceName: string | null
  invitedBy: string | null
  createdAt: string
  expiresAt: string
}

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null)
export const normalizeEmail = (e: string) => e.trim().toLowerCase()

/** The shared guest account is made by a guest visit only: nobody can own it, invite it or give it a password. */
function notTheGuest(email: string) {
  if (normalizeEmail(email) === GUEST_EMAIL) throw new AuthError(400, 'this address belongs to the guest visits and cannot be used for a person')
}
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const WORKSPACE_ID = /^[a-z0-9][a-z0-9-]{1,38}$/

type Ctx = { ip?: string; userAgent?: string; redirect?: string }

/** A session made after the second step, and where the person was going. */
export type SecondStepSession = SessionStart & { redirect: string }

/**
 * Users, passwords, sessions, invitations, resets, members and workspaces.
 * Uses the root handle: these tables belong to the installation, not to one tenant.
 */
export class AccountService {
  private clock: Clock
  private mailer?: Mailer
  private consoleUrl: string
  private cost: ScryptCost
  private idleMs: number
  private absoluteMs: number
  private inviteTtl: number
  private resetTtl: number
  private loginFails: RateLimiter
  private loginByIp: RateLimiter
  private resets: RateLimiter
  private resetAnswerMs: number
  private log?: Logger
  private guestByIp: RateLimiter
  /** Whether this installation was told to let guests in (`AP_GUEST_LOGIN=1`). */
  readonly guestOn: boolean
  readonly twoFactor: TwoFactor
  /** A hash to verify against when the email is unknown, so unknown and wrong cost the same time. */
  private dummyHash?: Promise<string>

  constructor(private root: DatabaseRoot, o: AccountOptions = {}) {
    this.clock = o.clock ?? { now: () => new Date() }
    this.mailer = o.mailer
    this.consoleUrl = (o.consoleUrl ?? 'http://localhost:8787').replace(/\/$/, '')
    this.cost = o.cost ?? DEFAULT_COST
    this.idleMs = o.sessionIdleMs ?? 7 * DAY
    this.absoluteMs = o.sessionAbsoluteMs ?? 30 * DAY
    this.inviteTtl = o.inviteTtlMs ?? 7 * DAY
    this.resetTtl = o.resetTtlMs ?? HOUR
    const la = o.loginAttempts ?? { max: 8, windowMs: 15 * MIN }
    this.loginFails = new RateLimiter(la.max, la.windowMs, this.clock)
    this.loginByIp = new RateLimiter(la.max * 8, la.windowMs, this.clock)
    this.resets = new RateLimiter(5, HOUR, this.clock)
    this.resetAnswerMs = o.resetAnswerMs ?? 300
    this.log = o.log
    this.guestOn = o.guest === true
    this.guestByIp = new RateLimiter(30, HOUR, this.clock)
    this.twoFactor = new TwoFactor(root, this.clock, o.sealer, {
      event: (actor, action, target, detail, ip, db) => this.event(actor, action, target, detail, ip, db),
      emailOf: (userId) => this.emailOf(userId),
      checkPassword: async (userId, password, ctx) => {
        const u = (await root.query('select email, password_hash from users where id = $1', [userId]))[0]
        if (!u) throw new AuthError(404, 'user not found')
        if (!u.password_hash) return
        const passed = this.passwordTry(u.email, ctx.ip)
        if (!(await verifyPassword(password ?? '', u.password_hash))) throw new AuthError(401, 'the current password is wrong', 'bad_credentials')
        passed()
      },
    })
  }

  get mailConfigured(): boolean {
    return this.mailer?.configured === true
  }

  private now() {
    return this.clock.now()
  }
  private at(ms = 0) {
    return new Date(this.now().getTime() + ms).toISOString()
  }

  private async event(actor: string, action: string, target?: string, detail: object = {}, ip?: string, db: Database = this.root) {
    await db.query('insert into account_events (at, actor, action, target, detail, ip) values ($1::timestamptz,$2,$3,$4,$5::jsonb,$6)', [this.at(), actor, action, target ?? null, JSON.stringify(detail), ip ?? null])
  }

  // ---- users ----

  async hasUsers(): Promise<boolean> {
    return Number((await this.root.query('select count(*)::int as n from users'))[0].n) > 0
  }

  private async insertUser(db: Database, u: { email: string; name?: string; password?: string }): Promise<string> {
    const email = normalizeEmail(u.email)
    if (!EMAIL.test(email)) throw new AuthError(400, 'that is not an email address')
    if (u.password !== undefined) {
      const why = checkPasswordPolicy(u.password, { email, name: u.name })
      if (why) throw new AuthError(400, why, 'weak_password')
    }
    if ((await db.query('select 1 from users where lower(email) = $1', [email])).length) throw new AuthError(409, 'an account with this email already exists', 'exists')
    const id = newAccountId('usr')
    const hash = u.password !== undefined ? await hashPassword(u.password, this.cost) : null
    await db.query('insert into users (id, email, name, password_hash, created_at) values ($1,$2,$3,$4,$5::timestamptz)', [id, email, (u.name ?? '').trim(), hash, this.at()])
    return id
  }

  /** First-run setup and the CLI: a user with a role. Setup refuses when any user exists. */
  async createUser(o: { email: string; name?: string; password?: string; role: Role; tenantId?: string | null }, opts: { onlyIfEmpty?: boolean; actor?: string } = {}): Promise<string> {
    const tenantId = isAgencyRole(o.role) ? null : (o.tenantId ?? null)
    notTheGuest(o.email)
    return this.root.transaction(async (tx) => {
      if (opts.onlyIfEmpty) {
        await tx.query('select pg_advisory_xact_lock(7001)')
        if (Number((await tx.query('select count(*)::int as n from users'))[0].n) > 0) throw new AuthError(409, 'setup is already done', 'setup_done')
      }
      if (tenantId) await this.needWorkspace(tx, tenantId)
      const id = await this.insertUser(tx, o)
      await tx.query('insert into memberships (id, user_id, role, tenant_id) values ($1,$2,$3,$4)', [newAccountId('mem'), id, o.role, tenantId])
      await this.event(opts.actor ?? 'system', 'user.created', id, { email: normalizeEmail(o.email), role: o.role, tenantId }, undefined, tx)
      return id
    })
  }

  async userByEmail(email: string) {
    const r = (await this.root.query('select id, email, name, password_hash, status from users where lower(email) = $1', [normalizeEmail(email)]))[0]
    return r && { id: r.id as string, email: r.email as string, name: r.name as string, passwordHash: (r.password_hash ?? null) as string | null, status: r.status as string }
  }

  async users() {
    const rows = await this.root.query('select u.id, u.email, u.name, u.status, u.created_at, u.last_login_at, f.secret_sealed is not null as two_factor from users u left join user_two_factor f on f.user_id = u.id order by u.email')
    return rows.map((u) => ({ id: u.id as string, email: u.email as string, name: u.name as string, status: u.status as string, createdAt: iso(u.created_at)!, lastLoginAt: iso(u.last_login_at), twoFactor: u.two_factor === true }))
  }

  /** The way back in for a lost phone and lost recovery codes: forgets both and signs the person out. */
  async resetTwoFactor(userId: string, actor: string, ctx: Ctx = {}) {
    await this.root.transaction(async (tx) => {
      if (!(await tx.query('select 1 from users where id = $1', [userId])).length) throw new AuthError(404, 'user not found')
      await this.twoFactor.remove(userId, tx)
      await tx.query('delete from sessions where user_id = $1', [userId])
      await this.event(actor, 'two_factor.reset', userId, {}, ctx.ip, tx)
    })
  }

  private async activeOwners(db: Database = this.root): Promise<number> {
    return Number((await db.query(`select count(*)::int as n from memberships m join users u on u.id = m.user_id where m.role = 'agency-owner' and u.status = 'active'`))[0].n)
  }

  async setUserStatus(userId: string, status: 'active' | 'disabled', actor: string) {
    await this.root.transaction(async (tx) => {
      const u = (await tx.query('select id from users where id = $1', [userId]))[0]
      if (!u) throw new AuthError(404, 'user not found')
      if (status === 'disabled') {
        const owner = (await tx.query(`select 1 from memberships where user_id = $1 and role = 'agency-owner'`, [userId])).length > 0
        if (owner && (await this.activeOwners(tx)) <= 1) throw new AuthError(409, 'this is the last active agency owner', 'last_owner')
        await tx.query('delete from sessions where user_id = $1', [userId])
        await this.twoFactor.dropChallenges(userId, tx)
      }
      await tx.query('update users set status = $2 where id = $1', [userId, status])
      await this.event(actor, status === 'disabled' ? 'user.disabled' : 'user.enabled', userId, {}, undefined, tx)
    })
  }

  // ---- the two-step rule for the installation ----

  async twoFactorRule() {
    return { required: await this.twoFactor.rule(), available: this.twoFactor.available }
  }

  /**
   * Requiring it needs a key and an owner who already has it, so nobody is locked out by the change. Everyone it
   * covers who has not set it up is signed out, and sets it up at the next sign-in. `off` needs neither.
   */
  async setTwoFactorRule(required: TwoFactorRule, actor: string, actingUserId?: string, ctx: Ctx = {}) {
    if (required !== 'off') {
      if (!this.twoFactor.available) throw new AuthError(409, 'two-step sign-in is not set up on this server (AP_ACCOUNT_KEY)', 'two_factor_unavailable')
      if (!actingUserId || !(await this.twoFactor.enrolled(actingUserId))) throw new AuthError(409, 'turn on two-step sign-in for your own account first', 'enrol_first')
    }
    const sessionsEnded = await this.root.transaction(async (tx) => {
      const from = await this.twoFactor.rule(tx)
      await tx.query(`insert into account_settings (key, value) values ('two_factor_required', $1) on conflict (key) do update set value = excluded.value`, [required])
      const ended = required === 'off' ? [] : await tx.query(
        `delete from sessions s where not exists (select 1 from user_two_factor f where f.user_id = s.user_id and f.secret_sealed is not null)
           and ($1::boolean or exists (select 1 from memberships m where m.user_id = s.user_id and m.role like 'agency-%')) returning s.id`,
        [required === 'everyone'],
      )
      await this.event(actor, 'two_factor.rule_changed', undefined, { from, to: required, sessionsEnded: ended.length }, ctx.ip, tx)
      return ended.length
    })
    return { required, available: this.twoFactor.available, sessionsEnded }
  }

  // ---- sessions ----

  private async principalFor(userId: string, sessionId: string): Promise<Principal | undefined> {
    const u = (await this.root.query(`select id, email, name from users where id = $1 and status = 'active'`, [userId]))[0]
    if (!u) return undefined
    const rows = await this.root.query(
      `select m.id, m.role, m.tenant_id, t.name as tname, t.status as tstatus, t.allow_prompts
       from memberships m left join tenants t on t.id = m.tenant_id where m.user_id = $1 order by m.created_at, m.id`,
      [userId],
    )
    const memberships: Membership[] = rows.map((r) => ({
      id: r.id, role: r.role as Role, tenantId: r.tenant_id ?? null,
      workspace: r.tenant_id ? { id: r.tenant_id, name: r.tname, status: r.tstatus, allowPrompts: r.allow_prompts === true } : undefined,
    }))
    if (u.email === GUEST_EMAIL) {
      // switched off means off at once, also for a visit that is going on
      if (!this.guestOn) return undefined
      return { userId: u.id, email: u.email, name: u.name, sessionId, guest: true, memberships: memberships.filter((m) => m.tenantId === GUEST_WORKSPACE).map((m) => ({ ...m, role: 'client-staff' as const })) }
    }
    return { userId: u.id, email: u.email, name: u.name, sessionId, memberships }
  }

  private async startSession(userId: string, ctx: Ctx, absoluteMs = this.absoluteMs): Promise<SessionStart> {
    const token = newToken('jfs_')
    const id = newAccountId('ses')
    const expires = this.at(Math.min(this.idleMs, absoluteMs))
    await this.root.query(
      `insert into sessions (id, token_hash, user_id, created_at, last_used_at, expires_at, absolute_expires_at, ip, user_agent)
       values ($1,$2,$3,$4::timestamptz,$4::timestamptz,$5::timestamptz,$6::timestamptz,$7,$8)`,
      [id, hashToken(token), userId, this.at(), expires, this.at(absoluteMs), ctx.ip ?? null, (ctx.userAgent ?? '').slice(0, 300) || null],
    )
    await this.root.query('update users set last_login_at = $2::timestamptz where id = $1', [userId, this.at()])
    return { token, expiresAt: expires, principal: (await this.principalFor(userId, id))! }
  }

  /** Looks a session token up. Slides the idle expiry forward (at most once a minute). Returns undefined when it is unknown, expired, or the user is disabled. */
  async authenticate(token: string): Promise<Principal | undefined> {
    const r = (await this.root.query(
      `select id, user_id, last_used_at, expires_at, absolute_expires_at from sessions where token_hash = $1`,
      [hashToken(token)],
    ))[0]
    if (!r) return undefined
    const now = this.now().getTime()
    if (new Date(r.expires_at).getTime() <= now || new Date(r.absolute_expires_at).getTime() <= now) {
      await this.root.query('delete from sessions where id = $1', [r.id])
      return undefined
    }
    if (now - new Date(r.last_used_at).getTime() > MIN) {
      const next = Math.min(now + this.idleMs, new Date(r.absolute_expires_at).getTime())
      await this.root.query('update sessions set last_used_at = $2::timestamptz, expires_at = $3::timestamptz where id = $1', [r.id, this.at(), new Date(next).toISOString()])
    }
    return this.principalFor(r.user_id, r.id)
  }

  private async emailOf(userId: string): Promise<string> {
    return (await this.root.query('select email from users where id = $1', [userId]))[0]?.email ?? userId
  }

  async logout(token: string, ctx: Ctx = {}) {
    const r = (await this.root.query('delete from sessions where token_hash = $1 returning user_id', [hashToken(token)]))[0]
    const email = r && (await this.emailOf(r.user_id))
    if (r && email !== GUEST_EMAIL) await this.event(email!, 'logout', r.user_id, {}, ctx.ip)
  }

  async sessions(userId: string) {
    const rows = await this.root.query('select id, created_at, last_used_at, expires_at, ip, user_agent from sessions where user_id = $1 and expires_at > $2::timestamptz and absolute_expires_at > $2::timestamptz order by created_at desc', [userId, this.at()])
    return rows.map((s) => ({ id: s.id as string, createdAt: iso(s.created_at)!, lastUsedAt: iso(s.last_used_at)!, expiresAt: iso(s.expires_at)!, ip: (s.ip ?? null) as string | null, userAgent: (s.user_agent ?? null) as string | null }))
  }

  async revokeSession(userId: string, sessionId: string, ctx: Ctx = {}) {
    const r = await this.root.query('delete from sessions where id = $1 and user_id = $2 returning id', [sessionId, userId])
    if (!r.length) throw new AuthError(404, 'session not found')
    await this.event(await this.emailOf(userId), 'session.revoked', userId, { sessionId }, ctx.ip)
  }

  /** Signs the person out everywhere but here. Returns how many sessions ended. */
  async endOtherSessions(userId: string, keepSessionId: string, ctx: Ctx = {}): Promise<number> {
    const r = await this.root.query('delete from sessions where user_id = $1 and id <> $2 returning id', [userId, keepSessionId])
    await this.event(await this.emailOf(userId), 'sessions.ended_others', userId, { count: r.length }, ctx.ip)
    return r.length
  }

  // ---- sign in ----

  /**
   * Every way in ends here. A session is made only when no second step is due; otherwise a challenge is stored and
   * thrown. The desktop app has no sign-in screen and proves itself with a secret of its own launch.
   */
  private async signIn(userId: string, ctx: Ctx, method: string): Promise<SessionStart> {
    if (method !== 'desktop') {
      const mode = (await this.twoFactor.enrolled(userId)) ? 'verify' : (await this.twoFactor.covers(userId)) ? 'setup' : undefined
      if (mode) throw await this.twoFactor.challenge(userId, mode, method, ctx)
    }
    return this.startSession(userId, ctx)
  }

  /** Whether a guest can come in now: switched on, set up by an owner, and with the sample workspace in place. */
  async guestAvailable(): Promise<boolean> {
    if (!this.guestOn || !(await this.hasUsers()) || !(await this.guestWorkspaceIsOurs())) return false
    if ((await this.workspace(GUEST_WORKSPACE))?.status !== 'active') return false
    return !(await this.root.query(`select 1 from users where email = $1 and status <> 'active'`, [GUEST_EMAIL])).length
  }

  /** The sample workspace is there and was made for guests, not by a person who happened to pick its name. */
  async guestWorkspaceIsOurs(): Promise<boolean> {
    return (await this.root.query(
      `select 1 from tenants t where t.id = $1 and exists (select 1 from account_events e where e.action = 'workspace.created' and e.target = t.id and e.actor = $2)`,
      [GUEST_WORKSPACE, GUEST_ACTOR],
    )).length > 0
  }

  /**
   * A short visit for someone without an account. The shared user is made on the first visit, never before the first
   * owner: until then the installation still shows its set-up page. Two-step sign-in is not asked, there is nothing to protect.
   */
  async startGuestSession(ctx: Ctx = {}): Promise<SessionStart> {
    if (!(await this.guestAvailable())) throw new AuthError(403, 'this installation does not let guests in', 'guest_off')
    const from = visitorNetwork(ctx.ip ?? '')
    if (this.guestByIp.blocked(from)) throw new AuthError(429, 'too many guest visits from this address, try again later', 'throttled')
    this.guestByIp.hit(from)
    const id = await this.root.transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(7002)') // two first visits at once make one user
      const known = (await tx.query('select id from users where email = $1', [GUEST_EMAIL]))[0]
      const user = (known?.id as string | undefined) ?? (await this.insertUser(tx, { email: GUEST_EMAIL, name: 'Guest' }))
      if (!(await tx.query('select 1 from memberships where user_id = $1 and tenant_id = $2', [user, GUEST_WORKSPACE])).length)
        await tx.query('insert into memberships (id, user_id, role, tenant_id) values ($1,$2,$3,$4)', [newAccountId('mem'), user, 'client-staff', GUEST_WORKSPACE])
      await tx.query('delete from sessions where user_id = $1 and absolute_expires_at <= $2::timestamptz', [user, this.at()])
      return user
    })
    // not written to the account events: visits would push what people did off the security screen
    this.log?.info('guest visit started')
    return this.startSession(id, ctx, GUEST_VISIT_MS)
  }

  /** The person of a challenge, refused when the account was disabled meanwhile. */
  private async stillActive(userId: string): Promise<string> {
    const u = (await this.root.query(`select email from users where id = $1 and status = 'active'`, [userId]))[0]
    if (!u) throw new AuthError(401, 'sign in again', 'challenge_expired')
    return u.email
  }

  private async afterSecondStep(userId: string, redirect: string | null, method: string, secondStep: 'totp' | 'recovery', ctx: Ctx): Promise<SecondStepSession> {
    const s = await this.startSession(userId, ctx)
    await this.event(s.principal.email, 'login', userId, { method, secondStep }, ctx.ip)
    return { ...s, redirect: redirect ?? '/' }
  }

  async verifySecondStep(challenge: string, code: string, ctx: Ctx = {}): Promise<SecondStepSession> {
    const c = await this.twoFactor.attempt(challenge)
    if (c.mode !== 'verify') throw new AuthError(409, 'set two-step sign-in up first', 'not_enabled')
    await this.stillActive(c.userId)
    const used = await this.twoFactor.check(c.userId, code, 'verify', ctx)
    await this.twoFactor.spend(challenge)
    return this.afterSecondStep(c.userId, c.redirect, c.method, used, ctx)
  }

  /** Set-up during sign-in, for a person the rule covers who has no phone bound yet. */
  async enrolDuringSignIn(challenge: string) {
    const c = await this.twoFactor.peek(challenge)
    if (c.mode !== 'setup') throw new AuthError(409, 'two-step sign-in is already on for this account', 'already_enabled')
    await this.stillActive(c.userId)
    return this.twoFactor.enrolStart(c.userId)
  }

  async confirmDuringSignIn(challenge: string, code: string, ctx: Ctx = {}): Promise<SecondStepSession & { recoveryCodes: string[] }> {
    const c = await this.twoFactor.attempt(challenge)
    if (c.mode !== 'setup') throw new AuthError(409, 'two-step sign-in is already on for this account', 'already_enabled')
    await this.stillActive(c.userId)
    const recoveryCodes = await this.twoFactor.enrolConfirm(c.userId, code, 'setup', ctx, challenge)
    await this.twoFactor.spend(challenge)
    return { ...(await this.afterSecondStep(c.userId, c.redirect, c.method, 'totp', ctx)), recoveryCodes }
  }

  /**
   * One try at a password, counted against the account and the address before the (slow) check, so tries sent at the
   * same moment cannot all get in. Call what it returns when the password was right: that clears the account and gives
   * the address its try back. Unknown emails are counted like real ones, so a lock says nothing about who has an account.
   */
  private passwordTry(email: string, ip: string | undefined): () => void {
    if (this.loginFails.blocked(email) || (ip && this.loginByIp.blocked(ip))) throw new AuthError(429, 'too many sign-in attempts, try again in a few minutes', 'throttled')
    this.loginFails.hit(email)
    if (ip) this.loginByIp.hit(ip)
    return () => {
      this.loginFails.reset(email)
      if (ip) this.loginByIp.undo(ip)
    }
  }

  async login(email: string, password: string, ctx: Ctx = {}): Promise<SessionStart> {
    const key = normalizeEmail(email)
    const passed = this.passwordTry(key, ctx.ip)
    const u = await this.userByEmail(key)
    this.dummyHash ??= hashPassword('not-a-real-password-for-timing', this.cost)
    const ok = u?.passwordHash ? await verifyPassword(password, u.passwordHash) : (await verifyPassword(password, await this.dummyHash), false)
    if (!u || !ok || u.status !== 'active') {
      await this.event(key, 'login.failed', u?.id, {}, ctx.ip)
      throw new AuthError(401, 'wrong email or password', 'bad_credentials')
    }
    passed()
    if (needsRehash(u.passwordHash!, this.cost)) await this.root.query('update users set password_hash = $2 where id = $1', [u.id, await hashPassword(password, this.cost)])
    const s = await this.signIn(u.id, ctx, 'password')
    await this.event(u.email, 'login', u.id, { method: 'password' }, ctx.ip)
    return s
  }

  /** For OAuth: a session for a user the provider has vouched for. */
  async startSessionFor(userId: string, method: string, ctx: Ctx = {}): Promise<SessionStart> {
    const u = (await this.root.query(`select id, email, status from users where id = $1`, [userId]))[0]
    if (!u || u.status !== 'active') throw new AuthError(403, 'this account is disabled', 'disabled')
    const s = await this.signIn(userId, ctx, method)
    await this.event(u.email, 'login', userId, { method }, ctx.ip)
    return s
  }

  /** Whether this password is still the one the account has. Writes nothing and counts for no throttle: the console uses it to tell if the generated first password was replaced. */
  async passwordMatches(email: string, password: string): Promise<boolean> {
    const u = await this.userByEmail(normalizeEmail(email))
    return !!u?.passwordHash && (await verifyPassword(password, u.passwordHash))
  }

  async changePassword(userId: string, current: string, next: string, keepSessionId?: string, ctx: Ctx = {}) {
    const u = (await this.root.query('select email, name, password_hash from users where id = $1', [userId]))[0]
    if (!u) throw new AuthError(404, 'user not found')
    if (u.password_hash) {
      const passed = this.passwordTry(u.email, ctx.ip)
      if (!(await verifyPassword(current, u.password_hash))) throw new AuthError(401, 'the current password is wrong', 'bad_credentials')
      passed()
    }
    const why = checkPasswordPolicy(next, { email: u.email, name: u.name })
    if (why) throw new AuthError(400, why, 'weak_password')
    await this.root.query('update users set password_hash = $2 where id = $1', [userId, await hashPassword(next, this.cost)])
    await this.root.query('delete from sessions where user_id = $1 and id <> $2', [userId, keepSessionId ?? ''])
    // a reset link asked for before the change must not be able to undo it
    await this.root.query('update password_resets set used_at = $2::timestamptz where user_id = $1 and used_at is null', [userId, this.at()])
    await this.dropDeadLinks()
    await this.twoFactor.dropChallenges(userId)
    await this.event(u.email, 'password.changed', userId, {}, ctx.ip)
  }

  // ---- delivery of links ----

  /** Sends a message, or holds it for the owner when no SMTP connection exists. Returns whether it was emailed. */
  private async deliver(kind: 'invitation' | 'reset', to: string, subject: string, text: string, link: string): Promise<boolean> {
    const id = newAccountId('out')
    let status: 'sent' | 'held' | 'failed' = 'held'
    let error: string | null = null
    if (this.mailer?.configured) {
      try {
        await this.mailer.send({ to, subject, text })
        status = 'sent'
      } catch (e) {
        status = 'failed'
        error = String((e as Error).message ?? e).slice(0, 300)
      }
    }
    // a sent message keeps no link: the link is a secret and the recipient has it. The text is never kept: it holds the link.
    await this.dropDeadLinks()
    await this.root.query('insert into mail_outbox (id, to_email, subject, body, link, kind, status, error, created_at) values ($1,$2,$3,null,$4,$5,$6,$7,$8::timestamptz)', [
      id, to, subject, status === 'sent' ? null : link, kind, status, error, this.at(),
    ])
    return status === 'sent'
  }

  /** A held link signs somebody up or changes a password, so it goes as soon as it no longer works. */
  private async dropDeadLinks() {
    // earlier versions kept the text of a message that was not sent
    await this.root.query('update mail_outbox set body = null where body is not null')
    for (const row of await this.root.query<{ id: string; kind: string; link: string }>('select id, kind, link from mail_outbox where link is not null')) {
      const works = row.kind === 'reset'
        ? 'select 1 from password_resets where token_hash = $1 and used_at is null and expires_at > $2::timestamptz'
        : 'select 1 from invitations where token_hash = $1 and accepted_at is null and revoked_at is null and expires_at > $2::timestamptz'
      const token = /[?&]token=([^&]+)/.exec(row.link)?.[1] ?? ''
      if (!(await this.root.query(works, [hashToken(token), this.at()])).length) await this.root.query('delete from mail_outbox where id = $1', [row.id])
    }
  }

  /** Messages that were not emailed, with their links, for the agency owner. */
  async outbox(limit = 50) {
    await this.dropDeadLinks()
    const rows = await this.root.query(`select id, to_email, subject, link, kind, status, error, created_at from mail_outbox where status <> 'sent' order by created_at desc limit $1`, [limit])
    return rows.map((r) => ({ id: r.id as string, to: r.to_email as string, subject: r.subject as string, link: r.link as string | null, kind: r.kind as string, status: r.status as string, error: (r.error ?? null) as string | null, createdAt: iso(r.created_at)! }))
  }

  // ---- password reset ----

  private resetLink(token: string) {
    return `${this.consoleUrl}/reset-password?token=${token}`
  }

  private async makeReset(userId: string): Promise<string> {
    const token = newToken('jfr_')
    await this.root.query('update password_resets set used_at = $2::timestamptz where user_id = $1 and used_at is null', [userId, this.at()])
    await this.root.query('insert into password_resets (id, token_hash, user_id, created_at, expires_at) values ($1,$2,$3,$4::timestamptz,$5::timestamptz)', [newAccountId('rst'), hashToken(token), userId, this.at(), this.at(this.resetTtl)])
    return token
  }

  /** The person asks for a link. The answer never says whether the email is known. */
  /**
   * Answers after the same time whether or not the email has an account: a slow mail server must not show which
   * addresses are real. A message still on its way when the time is up is sent after the answer.
   */
  async requestReset(email: string, ctx: Ctx = {}): Promise<void> {
    const floor = new Promise<void>((done) => setTimeout(done, this.resetAnswerMs))
    const key = normalizeEmail(email)
    const ipKey = ctx.ip ? `ip:${ctx.ip}` : undefined
    if (this.resets.blocked(key) || (ipKey && this.resets.blocked(ipKey))) return floor
    this.resets.hit(key)
    if (ipKey) this.resets.hit(ipKey)
    const u = await this.userByEmail(key)
    if (!u || u.status !== 'active' || key === GUEST_EMAIL) return floor
    const link = this.resetLink(await this.makeReset(u.id))
    const sending = this.deliver('reset', u.email, 'Reset your Code Hands AI password', `Someone asked to reset the password for ${u.email}.\n\nOpen this link within ${Math.round(this.resetTtl / MIN)} minutes to choose a new one:\n${link}\n\nIf this was not you, ignore this message.`, link)
      .then(() => this.event(u.email, 'password.reset_requested', u.id, {}, ctx.ip))
      .catch((e) => this.log?.error('password reset message was not recorded', { error: e }))
    // without a mail server there is nothing slow to wait for: the link is in the outbox when this returns
    if (!this.mailer?.configured) await sending
    else await Promise.race([sending, floor])
    await floor
  }

  /** The owner makes a link by hand (works without mail). */
  async resetLinkFor(userId: string, actor: string): Promise<{ link: string; expiresAt: string }> {
    const u = (await this.root.query(`select id, email from users where id = $1 and status = 'active'`, [userId]))[0]
    if (!u) throw new AuthError(404, 'user not found')
    notTheGuest(u.email)
    const link = this.resetLink(await this.makeReset(userId))
    await this.event(actor, 'password.reset_link_made', userId)
    return { link, expiresAt: this.at(this.resetTtl) }
  }

  async confirmReset(token: string, password: string, ctx: Ctx = {}): Promise<void> {
    const r = (await this.root.query(
      `select p.id, p.user_id, u.email, u.name from password_resets p join users u on u.id = p.user_id
       where p.token_hash = $1 and p.used_at is null and p.expires_at > $2::timestamptz and u.status = 'active'`,
      [hashToken(token), this.at()],
    ))[0]
    if (!r) throw new AuthError(400, 'this reset link is not valid any more', 'bad_token')
    const why = checkPasswordPolicy(password, { email: r.email, name: r.name })
    if (why) throw new AuthError(400, why, 'weak_password')
    await this.root.transaction(async (tx) => {
      await tx.query('update users set password_hash = $2 where id = $1', [r.user_id, await hashPassword(password, this.cost)])
      await tx.query('update password_resets set used_at = $2::timestamptz where id = $1', [r.id, this.at()])
      await tx.query('delete from sessions where user_id = $1', [r.user_id])
      await this.twoFactor.dropChallenges(r.user_id, tx)
      await this.event(r.email, 'password.reset', r.user_id, {}, ctx.ip, tx)
    })
    await this.dropDeadLinks()
    // whoever can use a reset link owns the account: a lock left by guessing does not keep them out
    this.loginFails.reset(r.email)
    this.loginFails.reset(normalizeEmail(r.email))
  }

  // ---- workspaces ----

  private async needWorkspace(db: Database, id: string) {
    if (!(await db.query('select 1 from tenants where id = $1', [id])).length) throw new AuthError(404, `workspace ${id} not found`)
  }

  private ws(r: any): Workspace {
    return { id: r.id, name: r.name, status: r.status, contactEmail: r.contact_email ?? null, allowPrompts: r.allow_prompts === true, createdAt: iso(r.created_at)! }
  }

  async workspaces(only?: string[]): Promise<Workspace[]> {
    const rows = await this.root.query('select id, name, status, contact_email, allow_prompts, created_at from tenants order by name, id')
    return rows.filter((r) => !only || only.includes(r.id)).map((r) => this.ws(r))
  }

  async workspace(id: string): Promise<Workspace | undefined> {
    const r = (await this.root.query('select id, name, status, contact_email, allow_prompts, created_at from tenants where id = $1', [id]))[0]
    return r && this.ws(r)
  }

  async createWorkspace(o: { id: string; name: string; contactEmail?: string }, actor: string): Promise<Workspace> {
    if (!WORKSPACE_ID.test(o.id)) throw new AuthError(400, 'the workspace id must be 2 to 39 characters: lowercase letters, digits and dashes, not starting with a dash')
    if (!o.name.trim()) throw new AuthError(400, 'the workspace needs a name')
    if (await this.workspace(o.id)) throw new AuthError(409, 'a workspace with this id already exists')
    // together, because the event says who made it
    await this.root.transaction(async (tx) => {
      await tx.query('insert into tenants (id, name, contact_email) values ($1,$2,$3)', [o.id, o.name.trim(), o.contactEmail ?? null])
      await this.event(actor, 'workspace.created', o.id, { name: o.name }, undefined, tx)
    })
    return (await this.workspace(o.id))!
  }

  async updateWorkspace(id: string, patch: { name?: string; status?: 'active' | 'suspended'; contactEmail?: string | null; allowPrompts?: boolean }, actor: string): Promise<Workspace> {
    const cur = await this.workspace(id)
    if (!cur) throw new AuthError(404, `workspace ${id} not found`)
    await this.root.query('update tenants set name = $2, status = $3, contact_email = $4, allow_prompts = $5 where id = $1', [
      id, patch.name?.trim() || cur.name, patch.status ?? cur.status, patch.contactEmail === undefined ? cur.contactEmail : patch.contactEmail, patch.allowPrompts ?? cur.allowPrompts,
    ])
    await this.event(actor, 'workspace.updated', id, patch)
    return (await this.workspace(id))!
  }

  // ---- members ----

  /** Seats. `tenantIds` limits to client seats of those workspaces; without it, every seat including the agency. */
  async members(tenantIds?: string[]): Promise<MemberRow[]> {
    const rows = await this.root.query(
      `select m.id as mid, m.role, m.tenant_id, u.id as uid, u.email, u.name, u.status, u.last_login_at, t.name as tname
       from memberships m join users u on u.id = m.user_id left join tenants t on t.id = m.tenant_id order by u.email, m.created_at`,
    )
    return rows
      .filter((r) => !tenantIds || (r.tenant_id && tenantIds.includes(r.tenant_id)))
      .map((r) => ({ membershipId: r.mid, userId: r.uid, email: r.email, name: r.name, status: r.status, role: r.role as Role, tenantId: r.tenant_id ?? null, workspaceName: r.tname ?? null, lastLoginAt: iso(r.last_login_at) }))
  }

  async member(membershipId: string): Promise<MemberRow | undefined> {
    return (await this.members()).find((m) => m.membershipId === membershipId)
  }

  async setMemberRole(membershipId: string, role: Role, actor: string) {
    await this.root.transaction(async (tx) => {
      const m = (await tx.query('select id, user_id, role from memberships where id = $1', [membershipId]))[0]
      if (!m) throw new AuthError(404, 'member not found')
      if (isAgencyRole(m.role) !== isAgencyRole(role)) throw new AuthError(400, 'a seat cannot move between the agency and a client; invite the person again')
      if (m.role === 'agency-owner' && role !== 'agency-owner' && (await this.activeOwners(tx)) <= 1) throw new AuthError(409, 'this is the last active agency owner', 'last_owner')
      await tx.query('update memberships set role = $2 where id = $1', [membershipId, role])
      await this.event(actor, 'member.role_changed', m.user_id, { membershipId, from: m.role, to: role }, undefined, tx)
    })
  }

  async removeMember(membershipId: string, actor: string) {
    await this.root.transaction(async (tx) => {
      const m = (await tx.query('select id, user_id, role from memberships where id = $1', [membershipId]))[0]
      if (!m) throw new AuthError(404, 'member not found')
      if (m.role === 'agency-owner' && (await this.activeOwners(tx)) <= 1) throw new AuthError(409, 'this is the last active agency owner', 'last_owner')
      await tx.query('delete from memberships where id = $1', [membershipId])
      await this.event(actor, 'member.removed', m.user_id, { membershipId, role: m.role }, undefined, tx)
    })
  }

  // ---- invitations ----

  private inviteLink(token: string) {
    return `${this.consoleUrl}/accept-invite?token=${token}`
  }

  async invite(o: { email: string; role: Role; tenantId?: string | null; by: string }): Promise<{ id: string; link: string; emailed: boolean; expiresAt: string }> {
    const email = normalizeEmail(o.email)
    if (!EMAIL.test(email)) throw new AuthError(400, 'that is not an email address')
    notTheGuest(email)
    if (!isRole(o.role)) throw new AuthError(400, 'unknown role')
    const tenantId = isAgencyRole(o.role) ? null : (o.tenantId ?? null)
    if (!isAgencyRole(o.role) && !tenantId) throw new AuthError(400, 'a client role needs a workspace')
    let wsName = 'the agency'
    if (tenantId) {
      const w = await this.workspace(tenantId)
      if (!w) throw new AuthError(404, `workspace ${tenantId} not found`)
      wsName = w.name
    }
    const u = await this.userByEmail(email)
    if (u && (await this.root.query(`select 1 from memberships where user_id = $1 and coalesce(tenant_id,'') = $2`, [u.id, tenantId ?? ''])).length) throw new AuthError(409, 'this person already has a seat there', 'exists')
    await this.root.query(`update invitations set revoked_at = $3::timestamptz where lower(email) = $1 and coalesce(tenant_id,'') = $2 and accepted_at is null and revoked_at is null`, [email, tenantId ?? '', this.at()])
    const token = newToken('jfi_')
    const id = newAccountId('inv')
    const expiresAt = this.at(this.inviteTtl)
    await this.root.query('insert into invitations (id, token_hash, email, role, tenant_id, invited_by, created_at, expires_at) values ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8::timestamptz)', [id, hashToken(token), email, o.role, tenantId, o.by, this.at(), expiresAt])
    const link = this.inviteLink(token)
    const emailed = await this.deliver('invitation', email, `You are invited to ${wsName} on Code Hands AI`, `${o.by} invited you to ${wsName} on Code Hands AI as ${o.role}.\n\nAccept within ${Math.round(this.inviteTtl / DAY)} days:\n${link}`, link)
    await this.event(o.by, 'invitation.created', id, { email, role: o.role, tenantId })
    return { id, link, emailed, expiresAt }
  }

  async invitations(tenantIds?: string[]): Promise<InvitationRow[]> {
    const rows = await this.root.query(
      `select i.id, i.email, i.role, i.tenant_id, i.invited_by, i.created_at, i.expires_at, t.name as tname from invitations i left join tenants t on t.id = i.tenant_id
       where i.accepted_at is null and i.revoked_at is null and i.expires_at > $1::timestamptz order by i.created_at desc`,
      [this.at()],
    )
    return rows.filter((r) => !tenantIds || (r.tenant_id && tenantIds.includes(r.tenant_id))).map((r) => ({ id: r.id, email: r.email, role: r.role as Role, tenantId: r.tenant_id ?? null, workspaceName: r.tname ?? null, invitedBy: r.invited_by ?? null, createdAt: iso(r.created_at)!, expiresAt: iso(r.expires_at)! }))
  }

  async revokeInvitation(id: string, actor: string) {
    const r = await this.root.query('update invitations set revoked_at = $2::timestamptz where id = $1 and accepted_at is null and revoked_at is null returning id', [id, this.at()])
    if (!r.length) throw new AuthError(404, 'invitation not found')
    await this.dropDeadLinks()
    await this.event(actor, 'invitation.revoked', id)
  }

  /** What the accept page shows. Unknown, used, revoked and expired all look the same. */
  async invitationInfo(token: string) {
    const r = (await this.root.query(
      `select i.id, i.email, i.role, i.tenant_id, t.name as tname from invitations i left join tenants t on t.id = i.tenant_id
       where i.token_hash = $1 and i.accepted_at is null and i.revoked_at is null and i.expires_at > $2::timestamptz`,
      [hashToken(token), this.at()],
    ))[0]
    if (!r) throw new AuthError(404, 'this invitation is not valid any more', 'bad_token')
    const existing = await this.userByEmail(r.email)
    return { id: r.id as string, email: r.email as string, role: r.role as Role, tenantId: (r.tenant_id ?? null) as string | null, workspaceName: (r.tname ?? null) as string | null, hasAccount: !!existing }
  }

  /**
   * Accept by password. A new email gets an account. An email that already has an account must prove it with its password
   * (holding the link alone must not attach a seat to someone else's account).
   */
  async acceptInvitation(token: string, o: { name?: string; password: string }, ctx: Ctx = {}): Promise<SessionStart> {
    const inv = await this.invitationInfo(token)
    const existing = await this.userByEmail(inv.email)
    let userId: string
    if (existing) {
      const passed = this.passwordTry(existing.email, ctx.ip)
      if (!existing.passwordHash || !(await verifyPassword(o.password, existing.passwordHash)) || existing.status !== 'active') throw new AuthError(401, 'this email already has an account; enter its password to accept', 'bad_credentials')
      passed()
      userId = existing.id
      await this.grant(userId, inv.id, inv.role, inv.tenantId)
    } else {
      userId = await this.root.transaction(async (tx) => {
        const id = await this.insertUser(tx, { email: inv.email, name: o.name, password: o.password })
        await this.grantIn(tx, id, inv.id, inv.role, inv.tenantId)
        return id
      })
    }
    await this.dropDeadLinks()
    // recorded first: the gate below may stop here and ask for a code, and the seat is already given
    await this.event(inv.email, 'invitation.accepted', inv.id, { role: inv.role, tenantId: inv.tenantId, method: 'password' }, ctx.ip)
    return this.signIn(userId, ctx, 'password')
  }

  /** Accept for a person a provider has verified (OAuth). The invitation email must equal the verified email. Returns the user id. */
  async acceptInvitationRow(inv: { id: string; email: string; role: Role; tenant_id: string | null }, verifiedEmail: string, name: string): Promise<string> {
    if (normalizeEmail(verifiedEmail) !== normalizeEmail(inv.email)) throw new AuthError(403, `this invitation is for ${inv.email}, not ${verifiedEmail}`, 'wrong_email')
    const existing = await this.userByEmail(inv.email)
    const userId = await this.root.transaction(async (tx) => {
      const id = existing?.id ?? (await this.insertUser(tx, { email: inv.email, name }))
      await this.grantIn(tx, id, inv.id, inv.role, inv.tenant_id)
      return id
    })
    await this.dropDeadLinks()
    await this.event(inv.email, 'invitation.accepted', inv.id, { role: inv.role, tenantId: inv.tenant_id, method: 'oauth' })
    return userId
  }

  private async grant(userId: string, invitationId: string, role: Role, tenantId: string | null) {
    await this.root.transaction((tx) => this.grantIn(tx, userId, invitationId, role, tenantId))
  }

  private async grantIn(tx: Database, userId: string, invitationId: string, role: Role, tenantId: string | null) {
    const used = await tx.query('update invitations set accepted_at = $2::timestamptz where id = $1 and accepted_at is null and revoked_at is null returning id', [invitationId, this.at()])
    if (!used.length) throw new AuthError(404, 'this invitation is not valid any more', 'bad_token')
    await tx.query('insert into memberships (id, user_id, role, tenant_id) values ($1,$2,$3,$4) on conflict do nothing', [newAccountId('mem'), userId, role, tenantId])
    // a seat can bring a person under the two-step rule: the sessions they already have were made without it
    if (!(await this.twoFactor.enrolled(userId, tx)) && (await this.twoFactor.covers(userId, tx))) await tx.query('delete from sessions where user_id = $1', [userId])
  }

  // ---- OAuth identities (used by OAuthService) ----

  async identity(provider: string, subject: string): Promise<string | undefined> {
    return (await this.root.query('select user_id from oauth_identities where provider = $1 and subject = $2', [provider, subject]))[0]?.user_id
  }

  async linkIdentity(provider: string, subject: string, userId: string, email: string) {
    await this.root.query('insert into oauth_identities (provider, subject, user_id, email) values ($1,$2,$3,$4) on conflict do nothing', [provider, subject, userId, email])
    await this.event(email, 'identity.linked', userId, { provider })
  }

  async audit(limit = 100) {
    const rows = await this.root.query('select at, actor, action, target, detail, ip from account_events order by id desc limit $1', [limit])
    return rows.map((r) => ({ at: iso(r.at)!, actor: r.actor as string, action: r.action as string, target: (r.target ?? null) as string | null, detail: r.detail, ip: (r.ip ?? null) as string | null }))
  }
}
