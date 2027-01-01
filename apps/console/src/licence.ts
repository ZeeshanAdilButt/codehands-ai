import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { FileVault } from '@ap/control-api'
import { z } from 'zod'
import { HttpError } from './errors.ts'

/** Who sells the licence. The organization id is public: it is not a secret. */
export interface LicenceSeller {
  server: 'sandbox' | 'production'
  organization: string
  /** The License Keys benefit of Pro. Without it, a key of any product of the organization works. */
  benefit?: string
  /** Where a licence is bought. */
  checkout?: string
}

/** The seller from the environment. Without an organization there is no licence screen at all. */
export function licenceSeller(env: NodeJS.ProcessEnv): LicenceSeller | undefined {
  const organization = env.JIFFY_POLAR_ORGANIZATION?.trim().toLowerCase()
  if (!organization) return undefined
  if (!z.guid().safeParse(organization).success) throw new Error('JIFFY_POLAR_ORGANIZATION must be the organization id from Polar, Settings, General.')
  const server = env.JIFFY_POLAR_SERVER?.trim() || 'sandbox'
  if (server !== 'sandbox' && server !== 'production') throw new Error('JIFFY_POLAR_SERVER must be sandbox or production.')
  const benefit = env.JIFFY_POLAR_BENEFIT?.trim().toLowerCase() || undefined
  if (benefit && !z.guid().safeParse(benefit).success) throw new Error('JIFFY_POLAR_BENEFIT must be the id of the License Keys benefit.')
  const checkout = env.JIFFY_POLAR_CHECKOUT?.trim() || undefined
  if (checkout && !/^https:\/\/([a-z0-9-]+\.)*polar\.sh\//.test(checkout)) throw new Error('JIFFY_POLAR_CHECKOUT must be an https address of polar.sh.')
  return { server, organization, ...(benefit ? { benefit } : {}), ...(checkout ? { checkout } : {}) }
}

const API = { sandbox: 'https://sandbox-api.polar.sh', production: 'https://api.polar.sh' }
const DAY = 24 * 3600_000
/** How long a licence counts as active without a word from Polar. */
export const OFFLINE_DAYS = 14
const WAIT_MS = 15_000

const Key = z.object({ benefit_id: z.string(), display_key: z.string(), expires_at: z.string().nullable(), limit_activations: z.number().nullable() })
const Activated = z.object({ id: z.string().min(1), license_key: Key })

const Saved = z.object({
  server: z.enum(['sandbox', 'production']),
  organization: z.string(),
  key: z.string(),
  /** The key with its middle hidden, as Polar writes it. The only form that leaves this file. */
  displayKey: z.string(),
  /** Missing for a product that does not count computers. */
  activationId: z.string().optional(),
  computer: z.string(),
  activatedAt: z.number(),
  /** The last time that Polar said yes. */
  checkedAt: z.number(),
  expiresAt: z.string().nullable(),
  /** Polar said no: the key was cancelled, has run out, or this computer was taken off it. */
  refusedAt: z.number().optional(),
})
type Saved = z.infer<typeof Saved>

/** `unchecked`: nothing was refused, but Polar has not been reached for too long. */
export type LicenceState = 'none' | 'active' | 'unchecked' | 'refused'

export interface LicenceView {
  enabled: true
  sandbox: boolean
  state: LicenceState
  /** What to call this computer when nothing else is typed. */
  computer: string
  offlineDays: number
  checkout?: string
  licence?: { displayKey: string; computer: string; activatedAt: string; checkedAt: string; expiresAt: string | null; activeUntil: string }
  error?: string
}

/** Polar answered, and the answer is no. Anything else that goes wrong says nothing about the licence. */
class Refused extends Error {
  constructor(readonly status: 403 | 404, readonly detail: string) {
    super(detail)
  }
}

/** Until when the licence counts as active without asking again. */
const activeUntil = (s: Saved) => Math.min(s.checkedAt + OFFLINE_DAYS * DAY, s.expiresAt && Date.parse(s.expiresAt) > s.checkedAt ? Date.parse(s.expiresAt) : Infinity)

function stateOf(s: Saved | undefined, now: number): LicenceState {
  if (!s) return 'none'
  if (s.refusedAt) return 'refused'
  // a clock that was set back would otherwise stretch the days without a check
  return now < activeUntil(s) && now > s.checkedAt - DAY ? 'active' : 'unchecked'
}

/**
 * The licence of this computer, sold through Polar. It uses only the addresses of Polar that need no access token, because
 * a token inside an app that people download is not a secret. Only what is new in Pro asks for it (`requirePro`).
 */
export class Licence {
  readonly file: string
  private vault: FileVault
  private last: Promise<unknown> = Promise.resolve()

  constructor(private o: { dataDir: string; seller: LicenceSeller; computer: string; passphrase?: string; fetch?: typeof fetch; now?: () => number }) {
    this.file = join(o.dataDir, 'licence.enc.json')
    this.vault = new FileVault({ file: this.file, keyFile: join(o.dataDir, 'licence.key'), passphrase: o.passphrase })
  }

  private now() {
    return (this.o.now ?? Date.now)()
  }

  /** One at a time: a check that ends after Remove would otherwise write the licence back. */
  private inTurn<T>(f: () => Promise<T>): Promise<T> {
    const mine = this.last.then(f, f)
    this.last = mine.catch(() => undefined)
    return mine
  }

  /** What is saved for this seller. A licence of the sandbox is not one for the real shop. */
  private async load(): Promise<Saved | undefined> {
    this.vault.error = undefined
    const text = await this.vault.get('licence')
    if (this.vault.error) throw new HttpError(409, `The saved licence could not be opened. ${this.vault.error} Remove it, then enter the key again.`)
    if (!text) return undefined
    const s = Saved.parse(JSON.parse(text))
    return s.server === this.o.seller.server && s.organization === this.o.seller.organization ? s : undefined
  }

  private save(s: Saved) {
    return this.vault.set('licence', JSON.stringify(s))
  }

  private async ask(what: 'activate' | 'validate' | 'deactivate', body: Record<string, unknown>): Promise<unknown> {
    let res: Response
    let json: any
    try {
      res = await (this.o.fetch ?? fetch)(`${API[this.o.seller.server]}/v1/customer-portal/license-keys/${what}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json', 'polar-version': '2026-10' },
        body: JSON.stringify({ ...body, organization_id: this.o.seller.organization }),
        signal: AbortSignal.timeout(WAIT_MS),
      })
      if (res.status === 204) return undefined
      json = await res.json().catch(() => undefined)
    } catch {
      throw new HttpError(502, 'Polar could not be reached. Check the internet connection and try again.')
    }
    if (res.ok) return json
    // only Polar's own words count as a no: a proxy or a hotel sign-in page can answer 403 or 404 too
    if (res.status === 404 && json?.error === 'ResourceNotFound') throw new Refused(404, String(json.detail ?? ''))
    if (res.status === 403 && json?.error === 'NotPermitted') throw new Refused(403, String(json.detail ?? ''))
    if (res.status === 422) throw new HttpError(400, 'That does not look like a licence key. Copy it again from the email or the order page.')
    if (res.status === 429) throw new HttpError(502, 'Polar is getting too many requests. Wait a minute and try again.')
    throw new HttpError(502, `Polar answered ${res.status}. Try again later.`)
  }

  private read<S extends z.ZodTypeAny>(s: S, answer: unknown): z.infer<S> {
    const r = s.safeParse(answer)
    if (!r.success) throw new HttpError(502, 'Polar sent an answer that this version does not understand. Try again later.')
    return r.data
  }

  async view(): Promise<LicenceView> {
    const base = { enabled: true as const, sandbox: this.o.seller.server === 'sandbox', computer: this.o.computer, offlineDays: OFFLINE_DAYS, ...(this.o.seller.checkout ? { checkout: this.o.seller.checkout } : {}) }
    let s: Saved | undefined
    try {
      s = await this.load()
    } catch (e) {
      return { ...base, state: 'none', error: (e as Error).message }
    }
    const iso = (t: number) => new Date(t).toISOString()
    return {
      ...base,
      state: stateOf(s, this.now()),
      ...(s ? { licence: { displayKey: s.displayKey, computer: s.computer, activatedAt: iso(s.activatedAt), checkedAt: iso(s.checkedAt), expiresAt: s.expiresAt, activeUntil: iso(activeUntil(s)) } } : {}),
    }
  }

  /** What can be seen without asking Polar. */
  private looksWrong(key: string): string | undefined {
    if (key.includes('://')) return 'This is a link, not a licence key. Open the link in your browser to buy. The key is on the order page after that.'
    if (key.includes('*')) return 'This is the shortened key. Copy the whole key from your order.'
  }

  /** Throws unless this computer has an active licence. Only for what is new in Pro: what was free stays free. */
  async requirePro(what: string): Promise<void> {
    const { state } = await this.view()
    if (state === 'active') return
    throw new HttpError(403, state === 'unchecked' ? `${what} needs a licence that Polar confirmed lately. Open Settings, Licence and press Check now.` : `${what} is part of Pro. Enter a licence under Settings, Licence.`, { needsLicence: true })
  }

  activate(key: string, computer = this.o.computer): Promise<LicenceView> {
    return this.inTurn(async () => {
      const wrong = this.looksWrong(key)
      if (wrong) throw new HttpError(400, wrong)
      if (await this.load()) throw new HttpError(409, 'This computer already has a licence. Remove it first.')
      let activationId: string | undefined
      let got: z.infer<typeof Key>
      try {
        const a = this.read(Activated, await this.ask('activate', { key, label: computer }))
        activationId = a.id
        got = a.license_key
      } catch (e) {
        if (!(e instanceof Refused)) throw e
        if (e.status === 404) throw new HttpError(400, 'Polar does not know this key. Check that all of it was copied.')
        got = await this.withoutCount(key, e)
      }
      const giveBack = async () => {
        if (activationId) await this.ask('deactivate', { key, activation_id: activationId }).catch(() => undefined)
      }
      if (this.o.seller.benefit && got.benefit_id !== this.o.seller.benefit) {
        await giveBack()
        throw new HttpError(400, 'This key is for another product.')
      }
      const now = this.now()
      try {
        await this.save({ server: this.o.seller.server, organization: this.o.seller.organization, key, displayKey: got.display_key, activationId, computer, activatedAt: now, checkedAt: now, expiresAt: got.expires_at })
      } catch (e) {
        // give the place back, or the key would count a computer that does not have it
        await giveBack()
        throw e
      }
      return this.view()
    })
  }

  /** Polar refuses to activate a key of a product that does not count computers. Such a key is only checked. */
  private async withoutCount(key: string, why: Refused): Promise<z.infer<typeof Key>> {
    try {
      const k = this.read(Key, await this.ask('validate', { key }))
      if (k.limit_activations === null) return k
    } catch (e) {
      if (!(e instanceof Refused)) throw e
    }
    throw new HttpError(400, `Polar did not accept this key. It is used on as many computers as it allows, or it was cancelled or has run out.${why.detail ? ` Polar says: ${why.detail}` : ''}`)
  }

  /** Asks Polar now. Throws when Polar cannot be asked; what was known then stays as it is. */
  check(): Promise<LicenceView> {
    return this.inTurn(async () => {
      const s = await this.load()
      if (!s) throw new HttpError(409, 'There is no licence on this computer.')
      try {
        const k = this.read(Key, await this.ask('validate', { key: s.key, ...(this.o.seller.benefit ? { benefit_id: this.o.seller.benefit } : {}), ...(s.activationId ? { activation_id: s.activationId } : {}) }))
        await this.save({ ...s, displayKey: k.display_key, expiresAt: k.expires_at, checkedAt: this.now(), refusedAt: undefined })
      } catch (e) {
        if (!(e instanceof Refused)) throw e
        await this.save({ ...s, refusedAt: this.now() })
      }
      return this.view()
    })
  }

  /** Takes this computer off the key, then forgets the key. When Polar cannot be reached nothing is removed. */
  remove(): Promise<LicenceView> {
    return this.inTurn(async () => {
      const s = await this.load().catch(() => undefined)
      if (s?.activationId) {
        try {
          await this.ask('deactivate', { key: s.key, activation_id: s.activationId })
        } catch (e) {
          // Polar no longer knows the key or this computer: there is nothing to give back
          if (!(e instanceof Refused)) throw e
        }
      }
      rmSync(this.file, { force: true })
      return this.view()
    })
  }

  /** Asks Polar when a day has passed since the last yes, or since the licence ran out. Never throws. */
  async checkWhenDue(): Promise<void> {
    try {
      const s = await this.load()
      if (!s) return
      const now = this.now()
      if (stateOf(s, now) === 'active' && now - s.checkedAt < DAY) return
      await this.check()
    } catch {
      /* no internet, or a file that the screen explains: tried again at the next turn */
    }
  }

  /** Now and every six hours. Returns what stops it. */
  watch(): () => void {
    void this.checkWhenDue()
    const t = setInterval(() => void this.checkWhenDue(), 6 * 3600_000)
    t.unref()
    return () => clearInterval(t)
  }
}
