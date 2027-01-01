import type { Http, HttpRequest, HttpResponse } from '@ap/ports'
import { FakeApi } from './_kit.ts'

/** A stand-in mailbox to send from. It keeps what is sent and answers with the ids a mail system gives, so a reply finds its run. */
export class SentMail implements Http {
  private readonly kept = new FakeApi('MAIL')
  constructor(private readonly domain: string) {}
  /** What was sent, each with the id its reply names. */
  sent(): { messageId: string; to: string; subject: string; text: string; inReplyTo?: string }[] {
    return this.kept.at('/send').map((r) => ({ ...r.body, messageId: this.messageId(r.key ?? r.id) }))
  }
  /** From the key and not from a counter: an id is never given twice, also not after a restart. */
  private messageId(key: string) {
    return `<${key.slice(0, 32)}@${this.domain}>`
  }
  async request(req: HttpRequest): Promise<HttpResponse> {
    const r = await this.kept.request(req)
    if (r.status >= 300) return r
    const key = req.idempotencyKey ?? (r.body as { id: string }).id
    return { ...r, body: { messageId: this.messageId(key), threadId: `thread-${key.slice(0, 32)}`, alreadySent: r.status === 200 } }
  }
}

/** The stand-in mailbox as a connection of this workspace. */
export async function addSentMail(p: any, tenantId: string, name: string, domain: string): Promise<SentMail> {
  const mail = new SentMail(domain)
  const instance = `${tenantId}:${name}`
  p.registerHttp(instance, mail)
  await p.services.connections.upsert(tenantId, { name, env: 'live', kind: 'fake', settings: { instance }, readOnly: false, rateLimitPerMin: 600 })
  return mail
}
