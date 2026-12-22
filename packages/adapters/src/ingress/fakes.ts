import type { Broker, Mailbox, RawEmail } from '@ap/ports'

/** An inbox you fill by hand. Stand-in for IMAP or a mail API. Returns each message once unless `redeliver` is set. */
export class FakeMailbox implements Mailbox {
  private inbox: RawEmail[] = []
  private seen = new Set<string>()
  constructor(private redeliver = false) {}
  deliver(...mails: RawEmail[]) {
    this.inbox.push(...mails)
  }
  async fetchNew(): Promise<RawEmail[]> {
    const out = this.inbox.filter((m) => this.redeliver || !this.seen.has(m.messageId))
    for (const m of out) this.seen.add(m.messageId)
    return out
  }
}

/** In-memory stand-in for RabbitMQ: named queues, one handler each, a backlog until someone subscribes. */
export class FakeBroker implements Broker {
  private handlers = new Map<string, (m: { id: string; body: unknown }) => Promise<void>>()
  private backlog = new Map<string, { id: string; body: unknown }[]>()
  published = 0
  async subscribe(queue: string, handler: (m: { id: string; body: unknown }) => Promise<void>) {
    this.handlers.set(queue, handler)
    for (const m of this.backlog.get(queue) ?? []) await handler(m)
    this.backlog.delete(queue)
    return () => void this.handlers.delete(queue)
  }
  async publish(queue: string, body: unknown, id = `${queue}-${++this.published}`) {
    const h = this.handlers.get(queue)
    if (!h) {
      this.backlog.set(queue, [...(this.backlog.get(queue) ?? []), { id, body }])
      return
    }
    await h({ id, body })
  }
}
