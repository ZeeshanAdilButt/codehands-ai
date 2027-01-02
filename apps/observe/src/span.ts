import { z } from 'zod'

/** What another product sends: one step of an agent run. The guide for it is README.md, "The format". */

export const KINDS = ['agent', 'model', 'tool', 'retrieval', 'step'] as const
export const STATUSES = ['running', 'ok', 'error', 'cancelled', 'skipped'] as const
export const MOST_SPANS = 500
/** One row of D1 holds 2 MB. Input and output get this many bytes each. */
export const LONGEST_TEXT = 400_000
const LONGEST_META = 50_000

const SafeString = z.string().refine((v) => !v.includes('\u0000'), 'Must not contain null bytes.')
const Id = SafeString.min(1).max(200)
const When = z.union([z.iso.datetime({ offset: true }), z.number().int().min(0).max(8.64e15)]).transform((t) => (typeof t === 'number' ? t : Date.parse(t)))
const Count = z.number().int().min(0).max(1e12)

const SpanIn = z.object({
  id: Id,
  traceId: Id,
  parentId: Id.nullish(),
  name: SafeString.min(1).max(300),
  kind: z.enum(KINDS).default('step'),
  status: z.enum(STATUSES).optional(),
  startedAt: When,
  endedAt: When.nullish(),
  provider: SafeString.max(100).nullish(),
  model: SafeString.max(200).nullish(),
  tokensIn: Count.nullish(),
  tokensOut: Count.nullish(),
  /** Of this step alone. The steps of a run are added up, so a parent must not repeat what its children cost. */
  costUsd: z.number().min(0).max(1e6).nullish(),
  error: SafeString.nullish(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  metadata: z.record(SafeString, z.unknown()).nullish(),
  userId: Id.nullish(),
  sessionId: Id.nullish(),
}).strict().refine((s) => s.parentId == null || s.parentId !== s.id, {
  message: 'parentId cannot equal id',
  path: ['parentId'],
})

export const SpansIn = z.object({ spans: z.array(SpanIn).min(1).max(MOST_SPANS) }).strict()
export type NewSpan = z.input<typeof SpanIn>

export interface SpanRow {
  id: string; traceId: string; parentId: string | null; name: string; kind: string; status: string; startedAt: number; endedAt: number | null
  provider: string | null; model: string | null; tokensIn: number | null; tokensOut: number | null; costUsd: number | null
  error: string | null; input: string | null; output: string | null; metadata: string | null; userId: string | null; sessionId: string | null
}

const utf8 = new TextEncoder()
/** At most `max` bytes, and never half a character. */
export function cut(text: string, max: number): string {
  // a character is at most 3 bytes for each unit of its length
  if (text.length * 3 <= max) return text
  const bytes = utf8.encode(text)
  if (bytes.length <= max) return text
  let end = max
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--
  return new TextDecoder().decode(bytes.subarray(0, end))
}

/** Kept as JSON. A value that is too long is kept as its first part, and says so. */
function asJson(value: unknown, max: number): string | null {
  if (value === undefined || value === null) return null
  const text = JSON.stringify(value)
  if (text.length * 3 <= max || utf8.encode(text).length <= max) return text
  const start = typeof value === 'string' ? value : text
  // written as JSON again the text can grow (quotes, line ends), so it is cut until it fits
  for (let room = max; ; room = Math.floor(room / 2)) {
    const short = JSON.stringify({ cutTo: cut(start, room), fullLength: start.length })
    if (utf8.encode(short).length <= max) return short
  }
}

export function toRow(s: z.output<typeof SpanIn>): SpanRow {
  // two clocks can disagree by a little: a step never ends before it starts
  const endedAt = s.endedAt == null ? null : Math.max(s.endedAt, s.startedAt)
  return {
    id: s.id, traceId: s.traceId, parentId: s.parentId ?? null, name: s.name, kind: s.kind,
    status: s.status ?? (endedAt === null ? 'running' : s.error ? 'error' : 'ok'),
    startedAt: s.startedAt, endedAt, provider: s.provider ?? null, model: s.model ?? null,
    tokensIn: s.tokensIn ?? null, tokensOut: s.tokensOut ?? null, costUsd: s.costUsd ?? null, error: s.error ? cut(s.error, 10_000) : null,
    input: asJson(s.input, LONGEST_TEXT), output: asJson(s.output, LONGEST_TEXT), metadata: asJson(s.metadata, LONGEST_META),
    userId: s.userId ?? null, sessionId: s.sessionId ?? null,
  }
}
