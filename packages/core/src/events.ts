import { z } from 'zod'

/**
 * Every event type the system writes, and when. Screens are views over these rows (run tables, the live view,
 * rollups, alerts, replay), so adding a screen means adding a view, not changing how workers write.
 * A new event type is a new line here; the recorder refuses any type that is not listed.
 *
 * `data` of the events that carry something worth knowing:
 * - `run.requested`: workflow, trigger, dedupeKey, mode. `run.started`/`run.resumed`: bundleId.
 * - `run.waiting`: reason (`review`, `time`, `message` or `child`), and `review` or `wait` with what it waits for. `run.finished`: costUsd, tokens, steps, ms. `run.failed`: error, code.
 * - `node.started`: visit, use. `node.finished`: visit, port (the exit taken), output, ms, attempts, prompts.
 *   `node.failed`: visit, error. `node.retried`: visit, attempt, error.
 *   `node.retry_scheduled`: visit, attempt, error, at (next round), until (end of retry_for). `run.retry_scheduled`: at, reason.
 * - `call.*`: a CallRecord (name, inputHash, input, output, ms, costUsd, tokensIn/out, attempt, visit,
 *   replayed, noop). Replay reads these back.
 * - `replay.unanswered`: kind (`model`, `tool`, `connection`, `http` or `person`), name, visit.
 * - `review.asked`: reviewId, question, data, options. `review.answered`: answer. `review.changed`: changes.
 *   `review.expired`: nobody answered in time.
 * - `wait.started`: waitId, visit, kind, until (when it ends by itself). `wait.ended`: waitId, visit, kind,
 *   state (`answered` or `expired`), until, result. Replay reads the last one back and never waits.
 * - `workflow.started`: visit, runId, workflow, waits (whether the box waits for its end).
 */
export const EVENT_INFO = {
  'run.requested': 'a run row was created (before any worker touches it)',
  'run.started': 'a worker pinned the run to a bundle and began',
  'run.waiting': 'the run paused for a person, a time, a message or another run; the worker let go',
  'run.resumed': 'a worker continued a waiting run',
  'run.finished': 'the run ended with an output',
  'run.failed': 'the run ended with an error',
  'run.cancelled': 'a person cancelled a queued or waiting run',
  'run.retry_scheduled': 'a box waits to try again (retry_for); the worker let go and the run starts again at that time',
  'node.started': 'a box began a visit',
  'node.finished': 'a box visit ended with an output and an exit',
  'node.failed': 'a box visit ended with an error',
  'node.retried': 'the harness runs the box again (a try failed, with feedback for the model)',
  'node.retry_scheduled': 'a box failed its tries and gets another round later (retry_for)',
  'call.model': 'a model call, with input, output, tokens and cost',
  'call.tool': 'a tool call',
  'call.connection': 'a query on a database connection',
  'call.http': 'a request on an HTTP connection',
  'runner.event': 'progress from a long tool, such as a coding agent on a local runner',
  'review.asked': 'a box asked a person',
  'review.answered': 'a person answered',
  'review.changed': 'the person changed the data (also stored as feedback)',
  'review.expired': 'nobody answered a review in time, and the run went on without an answer',
  'wait.started': 'a box began to wait for a time, a message or another run',
  'wait.ended': 'the wait of a box was over, and the box went on',
  'workflow.started': 'a box started a run of another workflow',
  'replay.unanswered': 'a replay with no recording needed an outside answer or a person, and there was none',
  'memory.used': 'approved memories went into a prompt',
  'memory.proposed': 'not written as an event: a suggested memory is recorded in audit_log',
  'budget.exceeded': 'a run limit was passed and the run stopped',
  'policy.checked': 'a rule needs a person to approve this Action: whose approval it was, or that a replay went on without one',
  'policy.blocked': 'a policy rule stopped an Action',
  audit: 'not written yet: control-plane changes are in audit_log for now',
} as const satisfies Record<string, string>

export type EventType = keyof typeof EVENT_INFO
export const EVENT_TYPES = Object.keys(EVENT_INFO) as [EventType, ...EventType[]]
export function isEventType(t: string): t is EventType {
  return Object.prototype.hasOwnProperty.call(EVENT_INFO, t)
}

export const eventSchema = z.object({
  tenantId: z.string().min(1),
  runId: z.string().min(1),
  type: z.enum(EVENT_TYPES),
  nodeId: z.string().optional(),
  ts: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
  /** When set, writing the same key twice stores one event (used for resume safety). */
  key: z.string().optional(),
})
export type PlatformEvent = z.infer<typeof eventSchema>

/** Data carried by the recorded outside calls. Replay reads these back. */
export interface CallRecord {
  kind: 'model' | 'tool' | 'connection' | 'http'
  name: string
  inputHash: string
  input: unknown
  output: unknown
  ms: number
  costUsd?: number
  tokensIn?: number
  tokensOut?: number
  error?: string
  /** Which visit of the box made the call (a box in a for-each runs once per item). */
  visit?: number
}
