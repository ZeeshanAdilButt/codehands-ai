import type { Database } from './d1.ts'
import { toRow, SpansIn, type NewSpan } from './span.ts'
import { putSpans, type Project } from './store.ts'

/** Made-up runs of a made-up support agent, so that the page can be shown before anybody has connected. */

const ID = 'sample'
const NAME = 'Support agent'
const TRACES = 320
const DAY = 86_400_000

type Step = [name: string, kind: NewSpan['kind'], share: number, children?: Step[]]
interface Job { name: string; ms: number; input: string; output: string; steps: Step[]; fails?: [step: string, error: string] }

const JOBS: Job[] = [
  { name: 'Refund routing', ms: 3900, input: 'I was charged twice for my order.', output: 'Sent to billing with the two payment references.', fails: ['Validate route', 'Expected billing, got general.'],
    steps: [['Retrieve policy', 'retrieval', 0.16], ['Classify ticket', 'agent', 0.6, [['claude-haiku-5-5', 'model', 0.9]]], ['Validate route', 'tool', 0.24]] },
  { name: 'Order lookup', ms: 740, input: 'Where is order 48213?', output: 'It left the warehouse yesterday and arrives on Thursday.', fails: ['Find order', 'The order service did not answer in 5 seconds.'],
    steps: [['Find order', 'tool', 0.3], ['claude-haiku-5-5', 'model', 0.7]] },
  { name: 'Ticket triage', ms: 1620, input: 'The app closes when I open my invoices.', output: 'Priority: high. Team: mobile.',
    steps: [['Read ticket', 'step', 0.05], ['claude-haiku-5-5', 'model', 0.75], ['Set priority', 'tool', 0.2]] },
  { name: 'Policy search', ms: 2090, input: 'Can I return a gift without the receipt?', output: 'Yes, within 30 days, for store credit.',
    steps: [['Search policies', 'retrieval', 0.25], ['claude-sonnet-5-6', 'model', 0.75]] },
  { name: 'Invoice check', ms: 1180, input: 'Please check invoice INV-2207.', output: 'The total matches the order.', fails: ['Compare totals', 'The invoice has no total.'],
    steps: [['Read invoice', 'tool', 0.3], ['claude-haiku-5-5', 'model', 0.5], ['Compare totals', 'step', 0.2]] },
  { name: 'Draft reply', ms: 1340, input: 'Write to the customer that the part is back in stock.', output: 'Good news: the part you asked about is in stock again.',
    steps: [['Find customer', 'tool', 0.15], ['claude-sonnet-5-6', 'model', 0.85]] },
]
/** US dollars for a million tokens in and out. Made up, like everything here. */
const PRICE: Record<string, [number, number]> = { 'claude-haiku-5-5': [1, 5], 'claude-sonnet-5-6': [3, 15] }

/** The same numbers every time. */
function dice(seed: number) {
  let a = seed
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}

export function sampleSpans(now: number): NewSpan[] {
  const roll = dice(7)
  const out: NewSpan[] = []
  for (let n = 0; n < TRACES; n++) {
    // the newest few are one of each, so the list starts the way the design does
    const job = JOBS[n < JOBS.length ? n : Math.floor(roll() * JOBS.length)]!
    const ago = n < JOBS.length ? (n + 1) * 240_000 : 3_600_000 + roll() ** 1.5 * 29 * DAY
    const ms = Math.round(job.ms * (n === 0 ? 1 : 0.6 + roll() * 0.9 + (roll() > 0.96 ? 2 : 0)))
    const fails = job.fails && (n === 0 || (n >= JOBS.length && roll() < 0.06)) ? job.fails : undefined
    const start = Math.round(now - ago - ms)
    const traceId = `sample-${String(n).padStart(4, '0')}`
    let count = 0
    const add = (steps: Step[], parentId: string, from: number, length: number) => {
      let at = from
      for (const [name, kind, share, children] of steps) {
        const id = `${traceId}-${++count}`
        const took = Math.round(length * share)
        const bad = fails?.[0] === name
        const price = PRICE[name]
        const tokensIn = Math.round(600 + roll() * 2400)
        const tokensOut = Math.round(40 + roll() * 320)
        out.push({
          id, traceId, parentId, name, kind, startedAt: at, endedAt: at + took, status: bad ? 'error' : 'ok', error: bad ? fails![1] : null,
          ...(price ? { provider: 'anthropic', model: name, tokensIn, tokensOut, costUsd: (tokensIn * price[0] + tokensOut * price[1]) / 1e6, input: [{ role: 'user', content: job.input }], output: { role: 'assistant', content: job.output } } : { input: { text: job.input } }),
        })
        if (children) add(children, id, at, took)
        at += took
      }
    }
    out.push({ id: `${traceId}-0`, traceId, name: job.name, kind: 'agent', startedAt: start, endedAt: start + ms, status: fails ? 'error' : 'ok', error: fails?.[1] ?? null, input: job.input, output: fails ? null : job.output, userId: `customer-${1 + Math.floor(roll() * 40)}` })
    add(job.steps, `${traceId}-0`, start, ms)
  }
  return out
}

/** Makes the sample project, or makes it new again with today's times. */
export async function sampleProject(db: Database, now: number): Promise<Project> {
  await db.batch([
    db.prepare('INSERT INTO projects (id, name, sample, created_at) VALUES (?, ?, 1, ?) ON CONFLICT (id) DO NOTHING').bind(ID, NAME, now),
    db.prepare('DELETE FROM spans WHERE project_id = ?').bind(ID),
    db.prepare('DELETE FROM traces WHERE project_id = ?').bind(ID),
  ])
  const all = sampleSpans(now)
  for (let i = 0; i < all.length; i += 500) await putSpans(db, ID, SpansIn.parse({ spans: all.slice(i, i + 500) }).spans.map(toRow), now)
  return { id: ID, name: NAME, sample: true }
}
