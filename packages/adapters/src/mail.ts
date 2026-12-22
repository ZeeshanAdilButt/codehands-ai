import net from 'node:net'
import tls from 'node:tls'
import { randomBytes } from 'node:crypto'
import type { Mailer, MailMessage } from '@ap/ports'

/** Collects messages in memory. For tests and for a machine with no mail server. */
export class MemoryMailer implements Mailer {
  readonly configured = true
  sent: MailMessage[] = []
  async send(m: MailMessage) {
    this.sent.push(m)
  }
}

/** Used when no SMTP connection exists. The account service then holds the message for the owner. */
export class NoMailer implements Mailer {
  readonly configured = false
  async send(): Promise<void> {
    throw new Error('no SMTP connection is configured')
  }
}

export interface SmtpOptions {
  host: string
  port: number
  /** `tls`: encrypted from the start (usually port 465). `starttls`: upgrade on the open connection (587). `none`: plain text, only for a relay on the same machine. */
  security?: 'tls' | 'starttls' | 'none'
  user?: string
  pass?: string
  /** The From address, for example `Code Hands AI <no-reply@example.com>`. */
  from: string
  /** Name sent in EHLO. */
  helo?: string
  timeoutMs?: number
}

class SmtpFailure extends Error {}

type Reader = { next(): Promise<{ code: number; text: string }>; stop(): void }

/** Reads SMTP replies, which are lines `250-more` ... `250 last`, as one reply each. */
function makeReader(sock: net.Socket, timeoutMs: number): Reader {
  let buf = ''
  let lines: string[] = []
  const done: { code: number; text: string }[] = []
  let waiting: { res: (r: { code: number; text: string }) => void; rej: (e: Error) => void; timer: NodeJS.Timeout } | undefined
  let failed: Error | undefined
  const flush = () => {
    if (waiting && failed) {
      clearTimeout(waiting.timer)
      waiting.rej(failed)
      waiting = undefined
    } else if (waiting && done.length) {
      clearTimeout(waiting.timer)
      waiting.res(done.shift()!)
      waiting = undefined
    }
  }
  const onData = (d: Buffer) => {
    buf += d.toString('utf8')
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '')
      buf = buf.slice(i + 1)
      lines.push(line)
      if (/^\d{3}( |$)/.test(line)) {
        done.push({ code: Number(line.slice(0, 3)), text: lines.map((l) => l.slice(4)).join('\n') })
        lines = []
      }
    }
    flush()
  }
  const onEnd = () => {
    failed ??= new SmtpFailure('the mail server closed the connection')
    flush()
  }
  const onErr = (e: Error) => {
    failed ??= e
    flush()
  }
  sock.on('data', onData)
  sock.on('end', onEnd)
  sock.on('error', onErr)
  return {
    next: () =>
      new Promise((res, rej) => {
        if (failed && !done.length) return rej(failed)
        const timer = setTimeout(() => rej(new SmtpFailure('the mail server did not answer in time')), timeoutMs)
        waiting = { res, rej, timer }
        flush()
      }),
    stop: () => {
      sock.off('data', onData)
      sock.off('end', onEnd)
      sock.off('error', onErr)
    },
  }
}

const clean = (s: string) => s.replace(/[\r\n]+/g, ' ').trim()
const addressOf = (s: string) => /<([^>]+)>/.exec(s)?.[1] ?? s.trim()
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? clean(s) : `=?UTF-8?B?${Buffer.from(clean(s)).toString('base64')}?=`)

/** Builds the message text with CRLF line ends. The body is base64 so no line can start with a dot or break the protocol. */
export function buildMessage(from: string, m: MailMessage, now = new Date()): string {
  const domain = addressOf(from).split('@')[1] ?? 'localhost'
  const body = Buffer.from(m.text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n')
  return [
    `From: ${clean(from)}`,
    `To: ${clean(m.to)}`,
    `Subject: ${encodeHeader(m.subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${randomBytes(12).toString('hex')}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '',
  ].join('\r\n')
}

/**
 * A small SMTP client: EHLO, optional STARTTLS, AUTH PLAIN or LOGIN, one message per connection. No dependencies.
 * Tested against a local fake server on plain text and STARTTLS refusal; the TLS paths use node's tls module
 * and have not been run against a real provider.
 */
export class SmtpMailer implements Mailer {
  readonly configured = true
  constructor(private o: SmtpOptions) {}

  async send(m: MailMessage): Promise<void> {
    const { host, port } = this.o
    const security = this.o.security ?? 'starttls'
    const timeout = this.o.timeoutMs ?? 15000
    let sock: net.Socket = await new Promise((res, rej) => {
      const s = security === 'tls' ? tls.connect({ host, port, servername: host }, () => res(s)) : net.connect({ host, port }, () => res(s))
      s.once('error', rej)
    })
    let reader = makeReader(sock, timeout)
    const say = async (line: string, ...ok: number[]) => {
      sock.write(line + '\r\n')
      return expect(await reader.next(), ok, line.startsWith('AUTH') || /^[A-Za-z0-9+/=]{12,}$/.test(line) ? '(credentials)' : line)
    }
    try {
      expect(await reader.next(), [220], 'greeting')
      const helo = clean(this.o.helo ?? 'localhost')
      let caps = (await say(`EHLO ${helo}`, 250)).text
      if (security === 'starttls') {
        if (!/STARTTLS/i.test(caps)) throw new SmtpFailure('the mail server does not offer STARTTLS; refusing to send credentials in clear text')
        await say('STARTTLS', 220)
        reader.stop()
        sock = tls.connect({ socket: sock, servername: host })
        await new Promise<void>((res, rej) => {
          sock.once('secureConnect', res)
          sock.once('error', rej)
        })
        reader = makeReader(sock, timeout)
        caps = (await say(`EHLO ${helo}`, 250)).text
      }
      if (this.o.user) {
        if (security === 'none' && !/^(localhost|127\.|::1)/.test(host)) throw new SmtpFailure('refusing to send credentials without encryption to a remote host')
        if (/AUTH[^\n]*PLAIN/i.test(caps)) await say('AUTH PLAIN ' + Buffer.from(`\0${this.o.user}\0${this.o.pass ?? ''}`).toString('base64'), 235)
        else {
          await say('AUTH LOGIN', 334)
          await say(Buffer.from(this.o.user).toString('base64'), 334)
          await say(Buffer.from(this.o.pass ?? '').toString('base64'), 235)
        }
      }
      await say(`MAIL FROM:<${addressOf(clean(this.o.from))}>`, 250)
      await say(`RCPT TO:<${addressOf(clean(m.to))}>`, 250, 251)
      await say('DATA', 354)
      const data = buildMessage(this.o.from, m).replace(/^\./gm, '..')
      sock.write(data + '\r\n.\r\n')
      expect(await reader.next(), [250], 'message')
      await say('QUIT', 221).catch(() => undefined)
    } finally {
      reader.stop()
      sock.destroy()
    }
  }
}

function expect(r: { code: number; text: string }, ok: number[], what: string) {
  if (!ok.includes(r.code)) throw new SmtpFailure(`the mail server refused ${what}: ${r.code} ${r.text.split('\n')[0]}`)
  return r
}

/** SMTP from environment variables, or no mailer. `SMTP_URL` looks like `smtp://user:pass@host:587`, `smtps://...:465`, or `smtp://host:25?security=none`. */
export function mailerFromEnv(env: Record<string, string | undefined> = process.env): Mailer {
  const url = env.SMTP_URL
  if (!url) return new NoMailer()
  const u = new URL(url)
  const secure = u.protocol === 'smtps:'
  const security = (u.searchParams.get('security') as SmtpOptions['security']) ?? (secure ? 'tls' : 'starttls')
  return new SmtpMailer({
    host: u.hostname,
    port: Number(u.port || (secure ? 465 : 587)),
    security,
    user: u.username ? decodeURIComponent(u.username) : undefined,
    pass: u.password ? decodeURIComponent(u.password) : undefined,
    from: env.SMTP_FROM ?? 'Code Hands AI <no-reply@localhost>',
    helo: env.SMTP_HELO,
  })
}
