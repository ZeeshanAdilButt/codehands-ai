import type { Http, Mailbox, RawEmail } from '@ap/ports'
import { parseSecret, type DriverContext } from '../fetch.ts'
import { composeMime, parseMime, type OutgoingMail } from './mime.ts'
import type { CursorStore } from './gmail.ts'

/** The few IMAP operations the platform needs. The real one wraps `imapflow`; tests use a fake. */
export interface ImapSession {
  /** UIDVALIDITY of the mailbox. If it changes, old UIDs mean nothing. */
  uidValidity(): Promise<string>
  /** Messages with uid greater than `afterUid`, in uid order, at most `limit`. */
  fetchAfter(afterUid: number, limit: number): Promise<{ uid: number; source: Buffer }[]>
  addFlags(uid: number, flags: string[]): Promise<void>
  move(uid: number, destination: string): Promise<void>
  close(): Promise<void>
}

export interface ImapSettings {
  host: string
  port?: number
  secure?: boolean
  mailbox?: string
  user: string
  /** Password or app password. Comes from the vault, never from settings. */
  password: string
}

/** Real session on `imapflow` (docs: https://imapflow.com). Not used in tests. */
export async function openImapSession(s: ImapSettings): Promise<ImapSession> {
  const { ImapFlow } = await import('imapflow')
  const client = new ImapFlow({ host: s.host, port: s.port ?? 993, secure: s.secure ?? true, auth: { user: s.user, pass: s.password }, logger: false })
  // imapflow reports a connection that breaks (reset, timeout) as an 'error' event, and an event with no listener throws
  // in the whole process. The command that is waiting fails by itself; this keeps the process alive and the reason at hand.
  let lost: Error | undefined
  client.on('error', (e: Error) => {
    lost ??= e
  })
  let lock: { release(): void } | undefined
  try {
    await client.connect()
    lock = await client.getMailboxLock(s.mailbox ?? 'INBOX')
  } catch (e) {
    // a connection that opened but could not be used (wrong mailbox, refused) must not stay open
    client.close()
    throw e
  }
  return {
    async uidValidity() {
      return String((client.mailbox as any).uidValidity)
    },
    async fetchAfter(afterUid, limit) {
      const out: { uid: number; source: Buffer }[] = []
      // `N:*` always includes the newest message even when it is older than N, so filter again
      for await (const m of client.fetch(`${afterUid + 1}:*`, { uid: true, source: true }, { uid: true })) {
        if (m.uid > afterUid && m.source) out.push({ uid: m.uid, source: m.source })
      }
      return out.sort((a, b) => a.uid - b.uid).slice(0, limit)
    },
    async addFlags(uid, flags) {
      await client.messageFlagsAdd(String(uid), flags, { uid: true })
    },
    async move(uid, destination) {
      await client.messageMove(String(uid), destination, { uid: true })
    },
    async close() {
      try {
        lock?.release()
        if (lost) client.close()
        else await client.logout()
      } catch {
        // already gone, or the server did not answer the logout: close the socket whatever it says
        client.close()
      }
    },
  }
}

/** IMAP as a `Mailbox`. The cursor is `uidValidity:lastUid`; a changed UIDVALIDITY starts again (ingress dedupes). */
export class ImapMailbox implements Mailbox {
  constructor(private open: () => Promise<ImapSession>, private o: { cursor: CursorStore; cursorKey?: string; maxPerPoll?: number; markSeen?: boolean }) {}

  async fetchNew(): Promise<RawEmail[]> {
    const key = this.o.cursorKey ?? 'imap:cursor'
    const s = await this.open()
    try {
      const validity = await s.uidValidity()
      const saved = (await this.o.cursor.get(key))?.split(':')
      const last = saved && saved[0] === validity ? Number(saved[1]) : 0
      const got = await s.fetchAfter(last, this.o.maxPerPoll ?? 50)
      const out: RawEmail[] = []
      for (const m of got) {
        out.push({ ...(await parseMime(m.source, `imap-${validity}-${m.uid}`)), imapUid: m.uid } as RawEmail)
        if (this.o.markSeen) await s.addFlags(m.uid, ['\\Seen'])
      }
      if (got.length) await this.o.cursor.set(key, `${validity}:${got[got.length - 1].uid}`)
      else if (!saved || saved[0] !== validity) await this.o.cursor.set(key, `${validity}:${last}`)
      return out
    } finally {
      await s.close()
    }
  }
}

export interface SmtpSettings {
  host: string
  port?: number
  secure?: boolean
  user?: string
  password?: string
  from?: string
}

/** A transport that takes one message. `nodemailer.createTransport` fits; tests pass `{ jsonTransport: true }`. */
export interface Mailer {
  sendMail(m: any): Promise<any>
}
export async function smtpTransport(s: SmtpSettings): Promise<Mailer> {
  const nodemailer = await import('nodemailer')
  return nodemailer.createTransport({ host: s.host, port: s.port ?? 587, secure: s.secure ?? false, auth: s.user ? { user: s.user, pass: s.password } : undefined })
}

/**
 * SMTP as the uniform mail `Http`: `POST /send` with an OutgoingMail. SMTP cannot ask "was this already sent?", so
 * a crash between send and record can send twice; the fixed Message-ID at least lets the receiver deduplicate.
 * Label and move are IMAP operations: `POST /flag` and `POST /move` need the `imap` settings too.
 */
export function mailHttp(o: { mailer: Mailer; from?: string; imap?: () => Promise<ImapSession> }): Http {
  return {
    async request(req) {
      if (req.method === 'POST' && req.url === '/send') {
        const m = req.body as OutgoingMail
        const messageId = m.messageId ?? (req.idempotencyKey ? `<${req.idempotencyKey}@jiffy.local>` : undefined)
        const info = await o.mailer.sendMail({ ...(await mailerFields(m)), from: m.from ?? o.from, messageId })
        return { status: 200, headers: {}, body: { messageId: info?.messageId ?? messageId, accepted: info?.accepted } }
      }
      if (req.method === 'POST' && (req.url === '/flag' || req.url === '/move') && o.imap) {
        const b = req.body as { uid: number; flags?: string[]; destination?: string }
        const s = await o.imap()
        try {
          if (req.url === '/flag') await s.addFlags(b.uid, b.flags ?? [])
          else await s.move(b.uid, b.destination ?? 'Archive')
        } finally {
          await s.close()
        }
        return { status: 200, headers: {}, body: { ok: true } }
      }
      return { status: 404, headers: {}, body: { error: `mail connection has no route ${req.method} ${req.url}` } }
    },
  }
}

async function mailerFields(m: OutgoingMail) {
  void composeMime
  return { to: m.to, cc: m.cc, subject: m.subject, text: m.text, html: m.html, inReplyTo: m.inReplyTo, references: m.references, attachments: m.attachments?.map((a) => ({ filename: a.filename, contentType: a.contentType, content: Buffer.from(a.content as any) })) }
}

/** Driver for kind `smtp`. settings: { host, port, secure, user, from, imap?: {host, port, mailbox} }. Secret: the password. */
export function smtpDriver() {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    const s = parseSecret(secret)
    const password = typeof s === 'string' ? s : s?.password
    const mailer = await smtpTransport({ host: settings.host, port: settings.port, secure: settings.secure, user: settings.user, password, from: settings.from })
    const imap = settings.imap && password ? () => openImapSession({ host: settings.imap.host, port: settings.imap.port, mailbox: settings.imap.mailbox, user: settings.imap.user ?? settings.user, password }) : undefined
    return mailHttp({ mailer, from: settings.from, imap })
  }
}

/** A mailer that builds the message and sends nothing (nodemailer's JSON transport). For tests and dry runs. */
export async function jsonMailer(): Promise<Mailer> {
  const nodemailer = await import('nodemailer')
  return nodemailer.createTransport({ jsonTransport: true })
}
