import type { Database, Http, Mailbox, RawEmail, Tool, Vault, WritableVault } from '@ap/ports'
import { createRestHttp, ok } from '../rest.ts'
import { parseSecret, b64url, type Deps, type DriverContext } from '../fetch.ts'
import { composeMime, parseMime, type OutgoingMail } from './mime.ts'

/**
 * Gmail through the official REST API (https://developers.google.com/workspace/gmail/api).
 * Scopes: gmail.readonly to read, gmail.modify to label (it also covers read), gmail.send to send.
 * Quota: 6,000 units per user per minute; messages.get with format=raw costs 60, list 5, modify 5, send 100,
 * history.list 2, watch 100. Source: the Gmail API quota page.
 */
export const GMAIL_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me'
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const GMAIL_SCOPES = { read: 'https://www.googleapis.com/auth/gmail.readonly', modify: 'https://www.googleapis.com/auth/gmail.modify', send: 'https://www.googleapis.com/auth/gmail.send' }

/** Where a mailbox remembers how far it has read (Gmail history id, IMAP uid). */
export interface CursorStore {
  get(key: string): Promise<string | undefined>
  set(key: string, value: string): Promise<void>
}
export class MemoryCursorStore implements CursorStore {
  private m = new Map<string, string>()
  async get(k: string) {
    return this.m.get(k)
  }
  async set(k: string, v: string) {
    this.m.set(k, v)
  }
}
/** Cursor in the `connector_state` table (see `connectorMigrations`). */
export class DbCursorStore implements CursorStore {
  constructor(private db: Database, private tenantId: string) {}
  async get(key: string) {
    const r = await this.db.query<{ value: string }>('select value from connector_state where tenant_id = $1 and key = $2', [this.tenantId, key])
    return r[0]?.value
  }
  async set(key: string, value: string) {
    await this.db.query(
      `insert into connector_state (tenant_id, key, value, updated_at) values ($1,$2,$3, now())
       on conflict (tenant_id, key) do update set value = excluded.value, updated_at = now()`,
      [this.tenantId, key, value],
    )
  }
}

export interface GmailVaultToken {
  accessToken: string
  refreshToken?: string
  expiresAt?: number
  clientId?: string
  clientSecret?: string
  email?: string
}

/**
 * Creates a Gmail REST `Http` client with automatic OAuth2 `refresh_token` exchange against
 * `GOOGLE_TOKEN_URL`, updating `Vault` whenever a refreshed `accessToken` is obtained.
 */
export function createGmailHttp(o: {
  secret: string
  vault?: Vault
  secretRef?: string
  clientId?: string
  clientSecret?: string
  deps?: Deps
  now?: () => number
}): Http {
  let creds: GmailVaultToken
  try {
    creds = JSON.parse(o.secret) as GmailVaultToken
  } catch {
    creds = { accessToken: o.secret }
  }
  const now = o.now ?? (() => Date.now())
  const fetchImpl = o.deps?.fetch ?? (globalThis.fetch as any)

  const getToken = async (): Promise<string> => {
    const needsRefresh = creds.expiresAt !== undefined && now() >= creds.expiresAt - 60_000
    if (!needsRefresh) return creds.accessToken
    const clientId = o.clientId ?? creds.clientId
    const clientSecret = o.clientSecret ?? creds.clientSecret
    if (!creds.refreshToken || !clientId || !clientSecret) return creds.accessToken

    const res = await fetchImpl(GOOGLE_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: creds.refreshToken,
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
      signal: AbortSignal.timeout(30_000),
    })
    const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string }
    if (res.status >= 300 || !body.access_token) {
      throw new Error(`gmail token refresh failed: ${body.error ?? res.status}`)
    }
    creds = {
      ...creds,
      accessToken: body.access_token,
      expiresAt: now() + (body.expires_in ?? 3600) * 1000,
    }
    if (o.secretRef && o.vault && typeof (o.vault as WritableVault).set === 'function') {
      await (o.vault as WritableVault).set(o.secretRef, JSON.stringify(creds))
    }
    return creds.accessToken
  }

  return createRestHttp({
    ...(o.deps ?? {}),
    baseUrl: GMAIL_BASE,
    auth: {
      apply: async (req) => ({
        ...req,
        headers: { ...req.headers, authorization: `Bearer ${await getToken()}` },
      }),
      invalidate: () => {
        creds.expiresAt = 0
      },
    },
    userAgent: 'CodeHandsAI/0.1',
  })
}

/**
 * Creates `search_messages` and `read_message` tools backed by `GmailClient` + automatic OAuth token refresh.
 */
export function createGmailMcpTools(o: {
  secret: string
  vault?: Vault
  secretRef?: string
  clientId?: string
  clientSecret?: string
  deps?: Deps
  now?: () => number
}): Tool[] {
  const http = createGmailHttp(o)
  const client = new GmailClient(http)

  return [
    {
      name: 'search_messages',
      description: 'Search Gmail messages by query (returns matching message ids and snippet metadata).',
      inputSchema: {
        type: 'object',
        properties: { q: { type: 'string' }, maxResults: { type: 'number' } },
      },
      async call(input: unknown) {
        const args = (input ?? {}) as { q?: string; maxResults?: number }
        const list = await client.list({ q: args.q, maxResults: args.maxResults ?? 10 })
        return { ids: list.ids, count: list.ids.length, nextPageToken: list.nextPageToken }
      },
    },
    {
      name: 'read_message',
      description: 'Read and parse a single Gmail message by id (from, to, subject, text, attachments).',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
      async call(input: unknown) {
        const { id } = (input ?? {}) as { id?: string }
        if (!id) throw new Error('read_message requires id')
        const raw = await client.getRaw(id)
        if (!raw) throw new Error(`message "${id}" not found`)
        const parsed = await parseMime(raw.raw, raw.id)
        return {
          id: raw.id,
          threadId: raw.threadId,
          from: parsed.from,
          to: parsed.to,
          subject: parsed.subject,
          text: parsed.body,
          attachments: (parsed.attachments ?? []).map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.data.length })),
        }
      },
    },
  ]
}

export interface GmailMessageRaw {
  id: string
  threadId: string
  labelIds: string[]
  historyId: string
  raw: Buffer
}

export class GmailClient {
  constructor(private http: Http) {}

  async profile(): Promise<{ emailAddress: string; historyId: string }> {
    return ok(await this.http.request({ method: 'GET', url: '/profile' }), 'gmail profile')
  }

  async list(o: { q?: string; labelIds?: string[]; maxResults?: number; pageToken?: string } = {}): Promise<{ ids: string[]; nextPageToken?: string }> {
    const p = new URLSearchParams()
    if (o.q) p.set('q', o.q)
    for (const l of o.labelIds ?? []) p.append('labelIds', l)
    p.set('maxResults', String(o.maxResults ?? 50))
    if (o.pageToken) p.set('pageToken', o.pageToken)
    const b = ok(await this.http.request({ method: 'GET', url: `/messages?${p}` }), 'gmail list')
    return { ids: (b.messages ?? []).map((m: any) => m.id), nextPageToken: b.nextPageToken }
  }

  /** `undefined` when the message is gone (deleted between the list and the get). */
  async getRaw(id: string): Promise<GmailMessageRaw | undefined> {
    const r = await this.http.request({ method: 'GET', url: `/messages/${encodeURIComponent(id)}?format=raw` })
    if (r.status === 404) return undefined
    const b = ok(r, 'gmail get')
    return { id: b.id, threadId: b.threadId, labelIds: b.labelIds ?? [], historyId: b.historyId, raw: Buffer.from(b.raw, 'base64url') }
  }

  async modify(id: string, o: { add?: string[]; remove?: string[] }): Promise<void> {
    ok(await this.http.request({ method: 'POST', url: `/messages/${encodeURIComponent(id)}/modify`, body: { addLabelIds: o.add ?? [], removeLabelIds: o.remove ?? [] } }), 'gmail modify')
  }

  async labels(): Promise<{ id: string; name: string }[]> {
    return ok(await this.http.request({ method: 'GET', url: '/labels' }), 'gmail labels').labels ?? []
  }

  /** Label ids by name, creating missing user labels. System labels (INBOX, UNREAD...) pass through. */
  async labelIds(names: string[]): Promise<string[]> {
    const SYSTEM = new Set(['INBOX', 'UNREAD', 'STARRED', 'IMPORTANT', 'SPAM', 'TRASH', 'SENT', 'DRAFT'])
    let known: { id: string; name: string }[] | undefined
    const out: string[] = []
    for (const n of names) {
      if (SYSTEM.has(n)) {
        out.push(n)
        continue
      }
      known ??= await this.labels()
      let l = known.find((x) => x.name === n)
      if (!l) {
        l = ok(await this.http.request({ method: 'POST', url: '/labels', body: { name: n, labelListVisibility: 'labelShow', messageListVisibility: 'show' } }), 'gmail create label')
        known.push(l!)
      }
      out.push(l!.id)
    }
    return out
  }

  /** Changes since `startHistoryId`. `expired` means Gmail no longer has that history: do a full sync. */
  async history(startHistoryId: string, o: { labelId?: string } = {}): Promise<{ expired: boolean; ids: string[]; historyId?: string }> {
    const ids = new Set<string>()
    let historyId: string | undefined
    let page: string | undefined
    do {
      const p = new URLSearchParams({ startHistoryId, historyTypes: 'messageAdded' })
      if (o.labelId) p.set('labelId', o.labelId)
      if (page) p.set('pageToken', page)
      const r = await this.http.request({ method: 'GET', url: `/history?${p}` })
      if (r.status === 404) return { expired: true, ids: [] }
      const b = ok(r, 'gmail history')
      for (const h of b.history ?? []) for (const a of h.messagesAdded ?? []) ids.add(a.message.id)
      historyId = b.historyId ?? historyId
      page = b.nextPageToken
    } while (page)
    return { expired: false, ids: [...ids], historyId }
  }

  /** Push notifications: Gmail publishes to your Pub/Sub topic. The watch lasts at most 7 days; renew daily. */
  async watch(topicName: string, labelIds: string[] = ['INBOX']): Promise<{ historyId: string; expiration: string }> {
    return ok(await this.http.request({ method: 'POST', url: '/watch', body: { topicName, labelIds, labelFilterBehavior: 'INCLUDE' } }), 'gmail watch')
  }
  async stopWatch(): Promise<void> {
    ok(await this.http.request({ method: 'POST', url: '/stop' }), 'gmail stop')
  }

  async send(raw: Buffer, threadId?: string): Promise<{ id: string; threadId: string }> {
    return ok(await this.http.request({ method: 'POST', url: '/messages/send', body: { raw: b64url(raw), ...(threadId ? { threadId } : {}) } }), 'gmail send')
  }

  /** True when a message with this Message-ID is already in the mailbox (search operator rfc822msgid). */
  async hasMessageId(messageId: string): Promise<boolean> {
    return (await this.list({ q: `rfc822msgid:${messageId.replace(/^<|>$/g, '')}`, maxResults: 1 })).ids.length > 0
  }
}

export interface GmailMailboxOptions {
  /** Gmail search used for the first sync and after an expired history, e.g. `in:inbox is:unread has:attachment`. */
  query?: string
  /** Only messages carrying this label count during incremental sync. */
  labelId?: string
  maxPerPoll?: number
  cursor: CursorStore
  cursorKey?: string
}

/** A message still to be taken in, and how often that failed. */
interface Waiting { id: string; tries: number }
/** So many failed tries (about ten minutes of polling) are not a passing problem any more: somebody is told. */
const TELL_AFTER = 10

/**
 * Gmail as a `Mailbox` for ingress. First poll lists by query and stores the mailbox history id; later polls ask
 * `history.list` for added messages. Everything is saved in one value, and only on `commit`, so a crash repeats
 * messages (ingress dedupes by Message-ID) and does not lose one. The history id always moves on; messages over the
 * limit of one poll, and those that could not be taken in, are kept beside it until they are. One limit: when Google has
 * dropped the history (after about a week without a poll), only the newest `maxPerPoll` messages are listed again.
 */
export class GmailMailbox implements Mailbox {
  constructor(private client: GmailClient, private o: GmailMailboxOptions) {}

  private last?: { historyId: string; offered: { messageId: string; w: Waiting }[]; rest: Waiting[] }

  async commit(failed: string[] = []): Promise<string[]> {
    if (!this.last) return []
    const { historyId, offered, rest } = this.last
    const again = offered.filter((o) => failed.includes(o.messageId)).map((o) => ({ messageId: o.messageId, w: { id: o.w.id, tries: o.w.tries + 1 } }))
    const waiting = [...rest, ...again.map((o) => o.w)]
    await this.o.cursor.set(this.key, waiting.length ? JSON.stringify({ historyId, waiting }) : historyId)
    this.last = undefined
    return again.filter((o) => o.w.tries === TELL_AFTER).map((o) => o.messageId)
  }

  private get key() {
    return this.o.cursorKey ?? 'gmail:history'
  }

  async fetchNew(): Promise<RawEmail[]> {
    const max = this.o.maxPerPoll ?? 50
    const kept = await this.o.cursor.get(this.key)
    const at: { historyId?: string; waiting: Waiting[] } = kept?.startsWith('{') ? JSON.parse(kept) : { historyId: kept, waiting: [] }
    const h = at.historyId ? await this.client.history(at.historyId, { labelId: this.o.labelId }) : undefined
    let ids: string[]
    let next: string
    if (h && !h.expired) {
      ids = h.ids
      next = h.historyId ?? at.historyId!
    } else {
      next = (await this.client.profile()).historyId
      ids = (await this.client.list({ q: this.o.query ?? 'in:inbox', maxResults: max })).ids
    }
    // what never failed goes first, so messages that keep failing cannot hold up new mail
    const known = new Set(at.waiting.map((w) => w.id))
    const todo = [...at.waiting, ...ids.filter((id) => !known.has(id)).map((id) => ({ id, tries: 0 }))].sort((a, b) => a.tries - b.tries)
    const now = todo.slice(0, max)
    const out: RawEmail[] = []
    const offered: { messageId: string; w: Waiting }[] = []
    for (const w of now) {
      const m = await this.client.getRaw(w.id)
      if (!m) continue
      if (m.labelIds.includes('SENT') || m.labelIds.includes('DRAFT')) continue
      const mail = await parseMime(m.raw, `gmail-${w.id}`).catch((e): RawEmail => ({ messageId: `gmail-${w.id}`, from: '', subject: '', body: '', unreadable: `the message cannot be read: ${(e as Error).message}` }))
      offered.push({ messageId: mail.messageId, w })
      out.push(Object.assign(mail, { gmailId: w.id, gmailThreadId: m.threadId, threadId: m.threadId }))
    }
    this.last = { historyId: next, offered, rest: todo.slice(max) }
    return out
  }
}

/** Decodes a Pub/Sub push body. The data is base64 JSON with the address and the new history id. */
export function parsePubSubPush(body: any): { emailAddress: string; historyId: string } | undefined {
  const data = body?.message?.data
  if (typeof data !== 'string') return undefined
  try {
    const j = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'))
    return j.emailAddress && j.historyId ? { emailAddress: j.emailAddress, historyId: String(j.historyId) } : undefined
  } catch {
    return undefined
  }
}

/**
 * Wraps a Gmail `Http` with two uniform mail routes that every mail connection offers, so components stay the same
 * for Gmail and SMTP: `POST /send` (JSON of OutgoingMail) and `POST /label` ({ messageId, add, remove } by label name).
 * Every other path passes through to the Gmail API.
 */
export function gmailMailHttp(inner: Http): Http {
  const client = new GmailClient(inner)
  return {
    async request(req) {
      req.signal?.throwIfAborted()
      if (req.method === 'POST' && req.url === '/send') {
        const m = req.body as OutgoingMail & { threadId?: string }
        const fixedId = m.messageId ?? (req.idempotencyKey ? `<${req.idempotencyKey}@jiffy.local>` : undefined)
        if (fixedId && (await client.hasMessageId(fixedId))) return { status: 200, headers: {}, body: { alreadySent: true, messageId: fixedId } }
        const raw = await composeMime({ ...m, messageId: fixedId })
        // looking up earlier mail takes time: a run stopped meanwhile sends nothing
        req.signal?.throwIfAborted()
        const sent = await client.send(raw, m.threadId)
        return { status: 200, headers: {}, body: { ...sent, messageId: fixedId } }
      }
      if (req.method === 'POST' && req.url === '/label') {
        const b = req.body as { messageId: string; add?: string[]; remove?: string[] }
        await client.modify(b.messageId, { add: await client.labelIds(b.add ?? []), remove: await client.labelIds(b.remove ?? []) })
        return { status: 200, headers: {}, body: { ok: true } }
      }
      return inner.request(req)
    },
  }
}

/**
 * Connection driver for kind `gmail`. settings: { userId? }. Secret (JSON): { clientId, clientSecret, refreshToken }.
 * The refresh token comes from the owner's one-time consent (Google OAuth, scopes above); this code only uses it.
 */
export function gmailDriver(deps: Deps = {}) {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    const s = parseSecret(secret)
    if (!s || typeof s === 'string') throw new Error('gmail secret must be JSON: { clientId, clientSecret, refreshToken }')
    const base = `https://gmail.googleapis.com/gmail/v1/users/${encodeURIComponent(settings.userId ?? 'me')}`
    const inner = createRestHttp({
      ...deps,
      baseUrl: base,
      userAgent: 'CodeHandsAI/0.1',
      auth: { type: 'oauth2_refresh', tokenUrl: GOOGLE_TOKEN_URL, clientId: s.clientId, clientSecret: s.clientSecret, refreshToken: s.refreshToken },
    })
    return gmailMailHttp(inner)
  }
}
