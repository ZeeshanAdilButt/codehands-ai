import { simpleParser } from 'mailparser'
import type { RawEmail } from '@ap/ports'

/**
 * RFC 822 bytes to the platform's `RawEmail`. The `messageId` is the Message-ID header, which is the dedupe key
 * (architecture.md, "How a run travels"). A message with no Message-ID gets a stable one made from `fallbackId`,
 * so the same message still deduplicates.
 */
export async function parseMime(source: Uint8Array | Buffer | string, fallbackId: string): Promise<RawEmail & { date?: string }> {
  const m = await simpleParser(Buffer.from(source as any))
  const messageId = m.messageId ?? `<${fallbackId}@no-message-id.invalid>`
  const text = m.text ?? (typeof m.html === 'string' ? m.html.replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/[ \t]+/g, ' ').trim() : '')
  return {
    messageId,
    from: m.from?.text ?? '',
    to: m.to ? (Array.isArray(m.to) ? m.to.map((t) => t.text).join(', ') : m.to.text) : undefined,
    subject: m.subject ?? '',
    body: text,
    attachments: (m.attachments ?? [])
      .filter((a) => a.contentDisposition !== 'inline' || a.filename)
      .map((a, i) => ({ filename: a.filename ?? `attachment-${i + 1}`, contentType: a.contentType, data: new Uint8Array(a.content) })),
    inReplyTo: m.inReplyTo,
    references: Array.isArray(m.references) ? m.references : m.references ? [m.references] : undefined,
    ...(byProgram(m.headers) ? { automatic: true } : {}),
    date: m.date?.toISOString(),
  }
}

/** Out of office notes and delivery reports say so in their headers: RFC 3834 for the first, RFC 3462 for the second. */
function byProgram(headers: Map<string, unknown>): boolean {
  const text = (name: string) => {
    const v = headers.get(name) as string | { value?: string } | undefined
    return String(typeof v === 'object' ? v?.value ?? '' : v ?? '').trim().toLowerCase()
  }
  const submitted = text('auto-submitted')
  return (submitted !== '' && !submitted.startsWith('no')) || !!text('x-autoreply') || !!text('x-autorespond') || text('precedence') === 'auto_reply' || text('content-type') === 'multipart/report'
}

export interface OutgoingMail {
  from?: string
  to: string | string[]
  cc?: string | string[]
  subject: string
  text?: string
  html?: string
  /** Fixed Message-ID so a retried send is recognisable. */
  messageId?: string
  inReplyTo?: string
  references?: string[]
  attachments?: { filename: string; contentType?: string; content: string | Uint8Array }[]
}

/** Builds the RFC 822 message with nodemailer's composer (no network). */
export async function composeMime(m: OutgoingMail): Promise<Buffer> {
  const { default: MailComposer } = await import('nodemailer/lib/mail-composer/index.js')
  const mail = new (MailComposer as any)({
    from: m.from,
    to: m.to,
    cc: m.cc,
    subject: m.subject,
    text: m.text,
    html: m.html,
    messageId: m.messageId,
    inReplyTo: m.inReplyTo,
    references: m.references,
    attachments: m.attachments?.map((a) => ({ filename: a.filename, contentType: a.contentType, content: Buffer.from(a.content as any) })),
  })
  return new Promise<Buffer>((resolve, reject) => mail.compile().build((e: Error | null, b: Buffer) => (e ? reject(e) : resolve(b))))
}
