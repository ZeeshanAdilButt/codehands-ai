import { NotFoundError } from '@ap/core'
import type { Database } from '@ap/ports'
import { krippendorffAlpha } from './agreement.ts'
import { QualityError, iso } from './util.ts'
import { labelFromReview, type Verdict } from './judges.ts'

/** What people say about runs. Each person has one mark per run or box; `human_labels` holds what they decided together. */

export const MARKS = ['pass', 'fail', 'cannot tell'] as const
export type Mark = (typeof MARKS)[number]
/** What was wrong, or what else a person wants to say with a pass, such as "tone" on a reply that is right. */
export const MARK_REASONS = ['wrong fact', 'missing point', 'tone', 'unsafe', 'only my taste'] as const
export type MarkReason = (typeof MARK_REASONS)[number]

interface MarkRow {
  label: Mark
  by: string
  note: string | null
  at: Date
}

/** More than half of those who could tell; when they are split the newest mark stands. Undefined when nobody could tell. */
export function decideLabel(marks: MarkRow[]): MarkRow | undefined {
  const told = marks.filter((m) => m.label !== 'cannot tell').sort((a, b) => b.at.getTime() - a.at.getTime())
  const pass = told.filter((m) => m.label === 'pass').length
  const label = pass * 2 === told.length ? told[0]?.label : pass * 2 > told.length ? 'pass' : 'fail'
  return told.find((m) => m.label === label)
}

export interface MarkInput {
  nodeId?: string
  by?: string
  note?: string
  reasons?: MarkReason[]
}

export async function setMark(db: Database, tenantId: string, runId: string, label: Mark, o: MarkInput): Promise<void> {
  if (!MARKS.includes(label)) throw new QualityError(400, 'label must be pass, fail or cannot tell')
  const reasons = [...new Set(o.reasons ?? [])]
  if (reasons.some((r) => !MARK_REASONS.includes(r))) throw new QualityError(400, `a reason is one of: ${MARK_REASONS.join(', ')}`)
  const node = o.nodeId ?? ''
  await db.transaction(async (tx) => {
    // locked, so that two people who mark at the same moment are both counted
    if (!(await tx.query('select 1 from runs where id = $1 for update', [runId])).length) throw new NotFoundError(`run ${runId} not found`)
    await tx.query(
      `insert into human_marks (tenant_id, run_id, node_id, by, label, reasons, note, created_at) values ($1,$2,$3,$4,$5,$6::jsonb,$7, clock_timestamp())
       on conflict (tenant_id, run_id, node_id, by) do update set label = excluded.label, reasons = excluded.reasons, note = excluded.note, created_at = excluded.created_at`,
      [tenantId, runId, node, o.by ?? '', label, JSON.stringify(reasons), o.note ?? null],
    )
    const marks = (await tx.query('select label, by, note, created_at from human_marks where run_id = $1 and node_id = $2', [runId, node])).map((m) => ({ label: m.label, by: m.by, note: m.note, at: new Date(m.created_at) }))
    const decided = decideLabel(marks)
    if (!decided) return void (await tx.query('delete from human_labels where run_id = $1 and node_id = $2', [runId, node]))
    await tx.query(
      `insert into human_labels (tenant_id, run_id, node_id, label, by, note) values ($1,$2,$3,$4,$5,$6)
       on conflict (tenant_id, run_id, node_id) do update set label = excluded.label, by = excluded.by, note = excluded.note, created_at = now()`,
      [tenantId, runId, node, decided.label, decided.by || null, decided.note],
    )
  })
}

export interface RunMarks {
  /** What the people decided, for the whole run. */
  label: Verdict | null
  note: string | null
  savedAt: string | null
  /** The mark of the person who asks. */
  mine: { label: Mark; reasons: MarkReason[]; note: string | null } | null
  /** How many people marked it. */
  people: number
  /** What the others said, without names, and only once the person has a mark: nobody should lean on them before. */
  others: { label: Mark; reasons: MarkReason[]; note: string | null }[] | null
}

export async function readMarks(db: Database, runId: string, o: { nodeId?: string; by?: string } = {}): Promise<RunMarks> {
  if (!(await db.query('select 1 from runs where id = $1', [runId])).length) throw new NotFoundError(`run ${runId} not found`)
  const at = [runId, o.nodeId ?? '']
  const [row] = await db.query('select label, note, created_at from human_labels where run_id = $1 and node_id = $2', at)
  const marks = await db.query('select by, label, reasons, note from human_marks where run_id = $1 and node_id = $2 order by created_at', at)
  const show = (m: Record<string, any>) => ({ label: m.label as Mark, reasons: m.reasons as MarkReason[], note: m.note as string | null })
  const mine = marks.find((m) => m.by === (o.by ?? ''))
  return { label: row?.label ?? null, note: row?.note ?? null, savedAt: iso(row?.created_at), mine: mine ? show(mine) : null, people: marks.length, others: mine ? marks.filter((m) => m !== mine).map(show) : null }
}

export interface MarkedRun {
  runId: string
  label: Verdict
  source: 'hand' | 'review'
  reason: string | null
  /** As many people said pass as fail. */
  split: boolean
  /** Retention removed what the run held. */
  purged: boolean
}

const JUDGED = `r.workflow = $1 and r.mode = 'live' and r.status = 'finished' and exists (select 1 from node_runs n where n.run_id = r.id and n.node_id = $2 and n.status = 'ok')`

/**
 * Live runs of a box that a person has judged, newest first: hand marks, else review answers. For an open text (`open`) an
 * approval with changes is no fail, because a change of tone is no error: it is counted in `askWhy` until somebody marks it.
 */
export async function markedRuns(db: Database, o: { workflow: string; nodeId: string; limit: number; open: boolean }): Promise<{ runs: MarkedRun[]; askWhy: number }> {
  const rows = await db.query(`select r.id, coalesce(r.meta->>'purged', 'false') = 'true' as purged from runs r where ${JUDGED} order by r.created_at desc, r.id desc limit $3`, [o.workflow, o.nodeId, o.limit])
  const ids = rows.map((r) => r.id as string)
  const group = <T extends Record<string, any>>(list: T[]) => list.reduce((m, x) => m.set(x.run_id, [...(m.get(x.run_id) ?? []), x]), new Map<string, T[]>())
  const places = ['', o.nodeId]
  const labels = group(await db.query('select run_id, node_id, label, note from human_labels where run_id = any($1::text[]) and node_id = any($2::text[])', [ids, places]))
  const marks = group(await db.query('select run_id, node_id, label from human_marks where run_id = any($1::text[]) and node_id = any($2::text[])', [ids, places]))
  const reviews = group(await db.query(`select run_id, answer from reviews where run_id = any($1::text[]) and status = 'answered' order by answered_at`, [ids]))

  const runs: MarkedRun[] = []
  let askWhy = 0
  for (const { id, purged } of rows as { id: string; purged: boolean }[]) {
    const hand = labels.get(id)?.find((h) => h.node_id === o.nodeId) ?? labels.get(id)?.[0]
    if (hand) {
      const said = (marks.get(id) ?? []).filter((m) => m.node_id === hand.node_id)
      const split = said.some((m) => m.label === 'pass') && said.filter((m) => m.label === 'pass').length === said.filter((m) => m.label === 'fail').length
      runs.push({ runId: id, label: hand.label, source: 'hand', reason: hand.note, split, purged })
      continue
    }
    const answers = (reviews.get(id) ?? []).map((r) => r.answer as { decision?: string; changes?: Record<string, unknown>; comment?: string } | null).filter((a) => labelFromReview(a))
    if (!answers.length) continue
    // what the decision alone says, when a change is not held against the text
    const fails = answers.filter((a) => labelFromReview(o.open ? { ...a, changes: undefined } : a) === 'fail')
    if (o.open && !fails.length && answers.some((a) => labelFromReview(a) === 'fail')) {
      askWhy++
      continue
    }
    const why = (fails[0] ?? answers[0])!.comment
    runs.push({ runId: id, label: fails.length ? 'fail' : 'pass', source: 'review', reason: typeof why === 'string' ? why : null, split: false, purged })
  }
  return { runs, askWhy }
}

export interface PeopleAgreement {
  /** Krippendorff's alpha over the runs that two or more people marked pass or fail. Null when it cannot be worked out. */
  alpha: number | null
  people: number
  /** Runs that two or more people marked pass or fail, and how many of those got the same mark from all of them. */
  sharedRuns: number
  sameMark: number
  cannotTell: number
  note: string
}

/** Do people agree with each other? No judge can agree with two people who do not. */
export async function peopleAgreement(db: Database, o: { workflow: string; nodeId: string }): Promise<PeopleAgreement> {
  const rows = await db.query(
    // one value per person and run: a mark on the box beats one on the whole run
    `select distinct on (m.run_id, m.by) m.run_id, m.by, m.label from human_marks m join runs r on r.id = m.run_id
     where ${JUDGED} and m.node_id in ('', $2) order by m.run_id, m.by, (m.node_id = $2) desc`,
    [o.workflow, o.nodeId],
  )
  const told = rows.filter((m) => m.label !== 'cannot tell')
  const units = new Map<string, string[]>()
  for (const m of told) units.set(m.run_id, [...(units.get(m.run_id) ?? []), m.label])
  const shared = [...units.values()].filter((u) => u.length > 1)
  const people = new Set(rows.map((m) => m.by)).size
  const { alpha } = krippendorffAlpha(shared)
  const note = !people ? 'Nobody has marked a run yet.'
    : people === 1 ? "One person's view: whether others would agree is not known."
    : !shared.length ? 'No run was marked pass or fail by two people, so whether they agree is not known.'
    : alpha === null ? `All ${shared.length} shared runs got the same mark, so there is nothing to tell agreement from chance. Share some of the other kind too.`
    : `On ${shared.length} shared runs. 1 is perfect agreement, 0 is what chance would give; it can look low when almost every mark is the same.`
  return { alpha, people, sharedRuns: shared.length, sameMark: shared.filter((u) => u.every((x) => x === u[0])).length, cannotTell: rows.length - told.length, note }
}
