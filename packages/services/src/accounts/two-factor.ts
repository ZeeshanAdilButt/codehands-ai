import type { Clock, Database, DatabaseRoot, Sealer } from '@ap/ports'
import { AuthError, SecondStepNeeded } from './errors.ts'
import { hashToken, newToken } from './tokens.ts'
import { base32Decode, matchStep, newRecoveryCodes, newTotpSecret, normaliseRecovery } from './totp.ts'

const MIN = 60_000
const CHALLENGE_TTL = 10 * MIN
const CHALLENGE_TRIES = 5
const PENDING_TTL = 15 * MIN
const WRONG_CODES = 10
const WRONG_WINDOW = 60 * MIN
const ISSUER = 'Code Hands AI'

export type SecondStepMode = 'verify' | 'setup'
export type TwoFactorRule = 'off' | 'agency' | 'everyone'

export interface Challenge {
  userId: string
  mode: SecondStepMode
  method: string
  redirect: string | null
}

type Ctx = { ip?: string }

export interface TwoFactorHost {
  event(actor: string, action: string, target?: string, detail?: object, ip?: string, db?: Database): Promise<void>
  emailOf(userId: string): Promise<string>
  /** Throws unless this is the person's password. An account without one (GitHub, Google) needs none. Counted like a sign-in try. */
  checkPassword(userId: string, password: string | undefined, ctx: Ctx): Promise<void>
}

const expired = () => new AuthError(401, 'that took too long, or there were too many tries; sign in again', 'challenge_expired')
const alreadyEnabled = () => new AuthError(409, 'two-step sign-in is already on for this account', 'already_enabled')
const notEnabled = () => new AuthError(409, 'two-step sign-in is not on for this account', 'not_enabled')

/**
 * Two-step sign-in: who is enrolled, the codes, and sign-ins that wait for one. Every place a code is checked counts
 * against the same limit, in the database, so it holds across processes. Secrets are sealed, recovery codes and
 * challenges are kept as hashes.
 */
export class TwoFactor {
  constructor(private root: DatabaseRoot, private clock: Clock, private sealer: Sealer | undefined, private host: TwoFactorHost) {}

  private at(ms = 0) {
    return new Date(this.clock.now().getTime() + ms).toISOString()
  }

  get available(): boolean {
    return this.sealer?.available() === true
  }

  async enrolled(userId: string, db: Database = this.root): Promise<boolean> {
    return (await db.query('select 1 from user_two_factor where user_id = $1 and secret_sealed is not null', [userId])).length > 0
  }

  async rule(db: Database = this.root): Promise<TwoFactorRule> {
    const v = (await db.query(`select value from account_settings where key = 'two_factor_required'`))[0]?.value
    return v === 'agency' || v === 'everyone' ? v : 'off'
  }

  /** Whether the installation's rule says this account must use two-step sign-in. */
  async covers(userId: string, db: Database = this.root): Promise<boolean> {
    const rule = await this.rule(db)
    if (rule === 'off') return false
    if (rule === 'everyone') return true
    return (await db.query(`select 1 from memberships where user_id = $1 and role like 'agency-%'`, [userId])).length > 0
  }

  // ---- challenges: a sign-in that passed the first step ----

  async challenge(userId: string, mode: SecondStepMode, method: string, ctx: Ctx & { redirect?: string }): Promise<SecondStepNeeded> {
    const token = newToken('jfc_')
    const expiresAt = this.at(CHALLENGE_TTL)
    await this.root.query('delete from sign_in_challenges where expires_at <= $1::timestamptz', [this.at()])
    await this.root.query('insert into sign_in_challenges (token_hash, user_id, mode, method, redirect, ip, expires_at) values ($1,$2,$3,$4,$5,$6,$7::timestamptz)', [
      hashToken(token), userId, mode, method, ctx.redirect ?? null, ctx.ip ?? null, expiresAt,
    ])
    return new SecondStepNeeded(token, mode, expiresAt)
  }

  private asChallenge(r: any): Challenge {
    if (!r) throw expired()
    return { userId: r.user_id, mode: r.mode, method: r.method, redirect: r.redirect ?? null }
  }

  /** Reads a challenge without using a try. */
  async peek(token: string): Promise<Challenge> {
    return this.asChallenge((await this.root.query('select user_id, mode, method, redirect from sign_in_challenges where token_hash = $1 and expires_at > $2::timestamptz and attempts < $3', [hashToken(token), this.at(), CHALLENGE_TRIES]))[0])
  }

  /** Uses one of the challenge's tries. */
  async attempt(token: string): Promise<Challenge> {
    return this.asChallenge((await this.root.query('update sign_in_challenges set attempts = attempts + 1 where token_hash = $1 and expires_at > $2::timestamptz and attempts < $3 returning user_id, mode, method, redirect', [hashToken(token), this.at(), CHALLENGE_TRIES]))[0])
  }

  /** Ends the challenge. Refuses when somebody else ended it first, so one challenge makes one session. */
  async spend(token: string): Promise<void> {
    if (!(await this.root.query('delete from sign_in_challenges where token_hash = $1 returning user_id', [hashToken(token)])).length) throw expired()
  }

  async dropChallenges(userId: string, db: Database = this.root, keepToken?: string) {
    await db.query('delete from sign_in_challenges where user_id = $1 and token_hash <> $2', [userId, keepToken ? hashToken(keepToken) : ''])
  }

  // ---- codes ----

  /** Counts a try before the code is looked at, so tries sent at the same moment cannot all get in. */
  private async countTry(userId: string) {
    const r = (await this.root.query(
      `update user_two_factor set
         fail_count = case when fail_since is null or fail_since <= $2::timestamptz then 1 else fail_count + 1 end,
         fail_since = case when fail_since is null or fail_since <= $2::timestamptz then $3::timestamptz else fail_since end
       where user_id = $1 returning fail_count`,
      [userId, this.at(-WRONG_WINDOW), this.at()],
    ))[0]
    if (r && Number(r.fail_count) > WRONG_CODES) throw new AuthError(429, 'too many wrong codes; try again in an hour', 'throttled')
  }

  private async wrong(userId: string, mode: string, ctx: Ctx): Promise<never> {
    await this.host.event(await this.host.emailOf(userId), 'two_factor.failed', userId, { mode }, ctx.ip)
    throw new AuthError(401, 'that code is not right, or was already used', 'bad_code')
  }

  private open(sealed: string, userId: string): Buffer {
    try {
      return base32Decode(this.sealer!.open(sealed, `totp:${userId}`))
    } catch {
      throw new AuthError(409, 'this server cannot read your two-step key; use a recovery code, or ask the owner to reset it', 'secret_unreadable')
    }
  }

  /** Six digits are a code from the app, anything else is tried as a recovery code. Either works once. */
  async check(userId: string, code: string, mode: string, ctx: Ctx = {}): Promise<'totp' | 'recovery'> {
    const row = (await this.root.query('select secret_sealed from user_two_factor where user_id = $1', [userId]))[0]
    if (!row?.secret_sealed) throw notEnabled()
    await this.countTry(userId)
    const typed = code.trim()
    let kind: 'totp' | 'recovery'
    if (/^\d{6}$/.test(typed)) {
      const step = matchStep(this.open(row.secret_sealed, userId), typed, this.clock.now().getTime())
      const used = step === undefined ? [] : await this.root.query('update user_two_factor set last_step = $2 where user_id = $1 and (last_step is null or last_step < $2) returning user_id', [userId, step])
      if (!used.length) return this.wrong(userId, mode, ctx)
      kind = 'totp'
    } else {
      const used = await this.root.query('update two_factor_recovery_codes set used_at = $3::timestamptz where user_id = $1 and code_hash = $2 and used_at is null returning code_hash', [userId, hashToken(normaliseRecovery(typed)), this.at()])
      if (!used.length) return this.wrong(userId, mode, ctx)
      kind = 'recovery'
      await this.host.event(await this.host.emailOf(userId), 'two_factor.recovery_used', userId, { left: await this.recoveryLeft(userId) }, ctx.ip)
    }
    await this.root.query('update user_two_factor set fail_count = 0, fail_since = null where user_id = $1', [userId])
    return kind
  }

  private async recoveryLeft(userId: string): Promise<number> {
    return Number((await this.root.query('select count(*)::int as n from two_factor_recovery_codes where user_id = $1 and used_at is null', [userId]))[0].n)
  }

  private async newCodes(userId: string, db: Database): Promise<string[]> {
    const codes = newRecoveryCodes()
    await db.query('delete from two_factor_recovery_codes where user_id = $1', [userId])
    for (const c of codes) await db.query('insert into two_factor_recovery_codes (user_id, code_hash, created_at) values ($1,$2,$3::timestamptz)', [userId, hashToken(normaliseRecovery(c)), this.at()])
    return codes
  }

  // ---- enrolling ----

  /** A new secret, kept aside until a code from it is proved. It never replaces one that is in use. */
  async enrolStart(userId: string): Promise<{ secret: string; otpauthUri: string }> {
    if (await this.enrolled(userId)) throw alreadyEnabled()
    if (!this.available) throw new AuthError(409, 'two-step sign-in is not set up on this server (AP_ACCOUNT_KEY)', 'two_factor_unavailable')
    const secret = newTotpSecret()
    const kept = await this.root.query(
      `insert into user_two_factor (user_id, pending_sealed, pending_expires_at) values ($1,$2,$3::timestamptz)
       on conflict (user_id) do update set pending_sealed = excluded.pending_sealed, pending_expires_at = excluded.pending_expires_at
       where user_two_factor.secret_sealed is null returning user_id`,
      [userId, this.sealer!.seal(secret, `totp:${userId}`), this.at(PENDING_TTL)],
    )
    if (!kept.length) throw alreadyEnabled()
    const issuer = encodeURIComponent(ISSUER)
    return { secret, otpauthUri: `otpauth://totp/${issuer}:${encodeURIComponent(await this.host.emailOf(userId))}?secret=${secret}&issuer=${issuer}` }
  }

  /** Turns two-step sign-in on when the code proves the new secret. Returns the recovery codes, shown this once. */
  async enrolConfirm(userId: string, code: string, mode: string, ctx: Ctx = {}, keepChallenge?: string): Promise<string[]> {
    const row = (await this.root.query('select secret_sealed, pending_sealed, pending_expires_at from user_two_factor where user_id = $1', [userId]))[0]
    if (row?.secret_sealed) throw alreadyEnabled()
    if (!row?.pending_sealed || new Date(row.pending_expires_at).getTime() <= this.clock.now().getTime()) throw new AuthError(409, 'start the set-up again', 'not_enabled')
    await this.countTry(userId)
    const typed = code.trim()
    const step = /^\d{6}$/.test(typed) ? matchStep(this.open(row.pending_sealed, userId), typed, this.clock.now().getTime()) : undefined
    if (step === undefined) return this.wrong(userId, mode, ctx)
    const codes = await this.root.transaction(async (tx) => {
      const done = await tx.query(
        `update user_two_factor set secret_sealed = pending_sealed, pending_sealed = null, pending_expires_at = null, enabled_at = $2::timestamptz, last_step = $3, fail_count = 0, fail_since = null
         where user_id = $1 and secret_sealed is null and pending_sealed = $4 returning user_id`,
        [userId, this.at(), step, row.pending_sealed],
      )
      if (!done.length) throw alreadyEnabled()
      return this.newCodes(userId, tx)
    })
    await this.dropChallenges(userId, this.root, keepChallenge)
    await this.host.event(await this.host.emailOf(userId), 'two_factor.enabled', userId, {}, ctx.ip)
    return codes
  }

  // ---- the signed-in person ----

  async status(userId: string) {
    const enabled = await this.enrolled(userId)
    return { available: this.available, enabled, required: await this.covers(userId), recoveryLeft: enabled ? await this.recoveryLeft(userId) : 0 }
  }

  /** The current password is asked for, so an open window is not enough to bind a phone to the account. */
  async start(userId: string, password: string | undefined, ctx: Ctx = {}) {
    if (await this.enrolled(userId)) throw alreadyEnabled()
    await this.host.checkPassword(userId, password, ctx)
    return this.enrolStart(userId)
  }

  /** Ends the person's other sessions: they were made without the second step. */
  async confirm(userId: string, code: string, keepSessionId?: string, ctx: Ctx = {}) {
    const recoveryCodes = await this.enrolConfirm(userId, code, 'confirm', ctx)
    await this.root.query('delete from sessions where user_id = $1 and id <> $2', [userId, keepSessionId ?? ''])
    return { recoveryCodes }
  }

  async disable(userId: string, code: string, ctx: Ctx = {}) {
    if (!(await this.enrolled(userId))) throw notEnabled()
    if (await this.covers(userId)) throw new AuthError(409, 'this installation requires two-step sign-in for your account', 'two_factor_required')
    await this.check(userId, code, 'disable', ctx)
    await this.root.transaction((tx) => this.remove(userId, tx))
    await this.host.event(await this.host.emailOf(userId), 'two_factor.disabled', userId, {}, ctx.ip)
  }

  async regenerate(userId: string, code: string, ctx: Ctx = {}) {
    if (!(await this.enrolled(userId))) throw notEnabled()
    await this.check(userId, code, 'recovery-codes', ctx)
    const recoveryCodes = await this.root.transaction((tx) => this.newCodes(userId, tx))
    await this.host.event(await this.host.emailOf(userId), 'two_factor.recovery_regenerated', userId, {}, ctx.ip)
    return { recoveryCodes }
  }

  /** Forgets the phone, the recovery codes and every half-done sign-in of this person. */
  async remove(userId: string, db: Database) {
    await db.query('delete from user_two_factor where user_id = $1', [userId])
    await db.query('delete from two_factor_recovery_codes where user_id = $1', [userId])
    await this.dropChallenges(userId, db)
  }
}
