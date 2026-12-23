import type { DatabaseRoot, Model } from '@ap/ports'
import type { MemoryEvidence, MemoryService } from '@ap/services'
import { QualityError, iso, parseModelJson } from './util.ts'

export interface LearningEvidence {
  kind: MemoryEvidence['kind']
  id: string
  runId: string
  at: string
  /** What the person changed or wrote, in a few words. */
  summary: string
}

export interface LearningBox {
  workflow: string
  nodeId: string
  corrections: number
  fails: number
  evidence: LearningEvidence[]
}

export interface LearningList {
  boxes: LearningBox[]
  /** Corrections and fail labels that no box with a prompt produced, so no memory can help with them. */
  unplaced: number
}

/** An item of evidence with the lines the model is shown for it. */
interface Item extends LearningEvidence {
  shown: string
}

/** The newest corrections and the newest fail labels looked at. */
const SCAN = 500
/** How many pieces of evidence go into one request; the rest stay listed for the next one. */
const PER_REQUEST = 8
const MAX_RULE = 400

const SYSTEM =
  'You help improve one box of an automated workflow. People looked at its results and corrected them or marked a run wrong. ' +
  'Write ONE short general rule, in plain words, that the box should remember so it does not make that mistake again. ' +
  'No names, ids, numbers or other details of a single case. If there is nothing general to learn, answer with an empty rule. ' +
  'Answer with JSON: {"rule": "the rule"}.'

const short = (v: unknown, max = 600) => (JSON.stringify(v ?? null) ?? 'null').slice(0, max)
const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').trim()
const same = (a: string, b: string) => oneLine(a).toLowerCase() === oneLine(b).toLowerCase()

/** True when `key` is a field anywhere inside `value`. The same rule prompt metrics use to tie a person's change to a box. */
function hasField(value: unknown, key: string): boolean {
  if (!value || typeof value !== 'object') return false
  if (!Array.isArray(value) && Object.hasOwn(value, key)) return true
  return Object.values(value).some((v) => hasField(v, key))
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** What differs between two values, named by place, so a change deep inside a list does not read the same on both sides. */
function differences(was: unknown, now: unknown, path: string): string[] {
  if (JSON.stringify(was) === JSON.stringify(now)) return []
  if (Array.isArray(was) && Array.isArray(now)) {
    if (was.length !== now.length) return [`${path}: ${was.length} entries, now ${now.length}`]
    return was.flatMap((v, i) => differences(v, now[i], `${path}, entry ${i + 1}`))
  }
  if (isRecord(was) && isRecord(now)) return [...new Set([...Object.keys(was), ...Object.keys(now)])].flatMap((k) => differences(was[k], now[k], `${path}.${k}`))
  return [`${path}: ${short(was, 60)} to ${short(now, 60)}`]
}

/**
 * The learning loop. Corrections people made in review and runs they marked wrong are tied to the box that produced the
 * mistake, and on request a model turns them into one rule, stored as a **proposed** memory of that box. Nothing here
 * approves anything: a person does that on the Memory screen, and only an approved memory reaches a prompt.
 * Only live runs count. A box can learn only if it uses a prompt, because that is where memories are added.
 */
export class LearningService {
  private busy = new Set<string>()

  constructor(
    private root: DatabaseRoot,
    private model: Model,
    private memory: MemoryService,
  ) {}

  /** What has not been turned into a memory yet, per box. Reads only; no model is called. */
  async list(tenantId: string): Promise<LearningList> {
    const { boxes, unplaced } = await this.collect(tenantId)
    return {
      unplaced,
      boxes: [...boxes.values()]
        .map((b) => ({
          workflow: b.workflow,
          nodeId: b.nodeId,
          corrections: b.items.filter((i) => i.kind === 'correction').length,
          fails: b.items.filter((i) => i.kind === 'label').length,
          evidence: b.items.map(({ shown: _, ...e }) => e),
        }))
        .sort((a, b) => a.workflow.localeCompare(b.workflow) || a.nodeId.localeCompare(b.nodeId)),
    }
  }

  private async collect(tenantId: string) {
    const db = this.root.forTenant(tenantId)
    const corrections = await db.query(
      `select f.id, f.run_id, f.node_id, f.review_id, f.before, f.after, f.created_at, r.workflow, v.answer
       from feedback f join runs r on r.id = f.run_id and r.mode <> 'replay' left join reviews v on v.id = f.review_id
       where f.after is not null order by f.created_at desc, f.id limit $1`,
      [SCAN],
    )
    const labels = await db.query(
      `select h.run_id, h.node_id, h.note, h.created_at, r.workflow from human_labels h join runs r on r.id = h.run_id and r.mode <> 'replay'
       where h.label = 'fail' order by h.created_at desc, h.run_id limit $1`,
      [SCAN],
    )
    const runIds = [...new Set([...corrections, ...labels].map((x) => x.run_id))]
    const nodes = runIds.length
      ? await db.query(`select run_id, node_id, visit, status, input, output, started_at, prompt_versions from node_runs where run_id = any($1::text[]) order by started_at desc nulls last, visit desc`, [runIds])
      : []
    const byRun = new Map<string, any[]>()
    for (const n of nodes) byRun.set(n.run_id, [...(byRun.get(n.run_id) ?? []), n])
    // boxes that can learn: finished, used a prompt, and their record is still there; newest first
    const learners = (runId: string) => (byRun.get(runId) ?? []).filter((n) => n.status === 'ok' && n.prompt_versions?.length && n.output !== null)

    // evidence a memory was already made from; a rejected one gives it back
    const made = await db.query(`select evidence, source_run_id from memories where status <> 'rejected'`)
    const used = new Set<string>(made.flatMap((m) => ((m.evidence ?? []) as MemoryEvidence[]).map((e) => `${e.box}|${e.id}`)))
    // a person wrote a memory from that run themselves, so its corrections are dealt with
    const byHand = new Set<string>(made.filter((m) => !m.evidence && m.source_run_id).map((m) => m.source_run_id as string))

    const boxes = new Map<string, { workflow: string; nodeId: string; items: Item[] }>()
    let unplaced = 0
    const add = (workflow: string, nodeId: string, item: Item) => {
      const key = `${workflow}/${nodeId}`
      if (used.has(`${key}|${item.id}`)) return
      const box = boxes.get(key) ?? { workflow, nodeId, items: [] }
      box.items.push(item)
      boxes.set(key, box)
    }

    for (const f of corrections) {
      if (byHand.has(f.run_id)) continue
      // the box that asked is often a review box with no prompt: the mistake is in an earlier box that produced the field
      const visit = Number(String(f.review_id).slice(String(f.review_id).lastIndexOf('_') + 1))
      const askedAt = (byRun.get(f.run_id) ?? []).find((n) => n.node_id === f.node_id && n.visit === visit)?.started_at
      const earlier = learners(f.run_id).filter((n) => !askedAt || new Date(n.started_at) <= new Date(askedAt))
      const placed = new Map<any, string[]>()
      for (const field of Object.keys(f.after)) {
        const box = earlier.find((n) => hasField(n.output, field))
        if (box) placed.set(box, [...(placed.get(box) ?? []), field])
      }
      if (!placed.size) unplaced++
      const comment = oneLine((f.answer as { comment?: string } | null)?.comment)
      for (const [box, fields] of placed) {
        const was = Object.fromEntries(fields.map((k) => [k, f.before?.[k] ?? box.output?.[k] ?? null]))
        const now = Object.fromEntries(fields.map((k) => [k, f.after[k]]))
        const diffs = fields.flatMap((k) => differences(was[k], now[k], k))
        const what = diffs.length ? `${diffs.slice(0, 3).join('; ')}${diffs.length > 3 ? ` and ${diffs.length - 3} more` : ''}` : fields.join(', ')
        add(f.workflow, box.node_id, {
          kind: 'correction', id: f.id, runId: f.run_id, at: iso(f.created_at)!,
          summary: `${what}${comment ? ` (${comment.slice(0, 200)})` : ''}`,
          shown: `A person corrected the result.\n   Box input: ${short(box.input)}\n   Box answered: ${short(box.output)}\n   What changed: ${what}\n   Wrong: ${short(was, 1500)}\n   Should be: ${short(now, 1500)}${comment ? `\n   Their reason: ${comment.slice(0, 300)}` : ''}`,
        })
      }
    }

    // a mark on one box beats a mark on the whole run, so a box that has its own is left to that one
    const own = new Set<string>(
      (runIds.length ? await db.query(`select run_id, node_id from human_labels where run_id = any($1::text[]) and node_id <> ''`, [runIds]) : []).map((h) => `${h.run_id}|${h.node_id}`),
    )
    for (const h of labels) {
      const newest = new Map<string, any>()
      for (const n of learners(h.run_id)) if ((h.node_id ? n.node_id === h.node_id : !own.has(`${h.run_id}|${n.node_id}`)) && !newest.has(n.node_id)) newest.set(n.node_id, n)
      if (!newest.size) unplaced++
      const note = oneLine(h.note)
      const what = h.node_id ? 'Box marked wrong' : 'Run marked wrong'
      for (const [nodeId, box] of newest) {
        add(h.workflow, nodeId, {
          kind: 'label', id: `label:${h.run_id}:${h.node_id}`, runId: h.run_id, at: iso(h.created_at)!,
          summary: note ? `${what}: ${note.slice(0, 200)}` : what,
          shown: `A person marked ${h.node_id ? 'what this box did' : 'the whole run'} wrong${h.node_id ? '' : ' (the mistake may belong to another box; if so, there is nothing to learn here)'}.\n   Box input: ${short(box.input)}\n   Box answered: ${short(box.output)}${note ? `\n   Their note: ${note.slice(0, 300)}` : ''}`,
        })
      }
    }

    for (const b of boxes.values()) b.items.sort((x, y) => y.at.localeCompare(x.at))
    return { boxes, unplaced }
  }

  /** Asks the model for one rule from a box's evidence and stores it as a proposed memory of that box. */
  async suggest(tenantId: string, o: { workflow: string; nodeId: string; model: string; by?: string }): Promise<{ id: string; text: string; corrections: number; fails: number }> {
    const key = `${o.workflow}/${o.nodeId}`
    const lock = `${tenantId}|${key}`
    if (this.busy.has(lock)) throw new QualityError(409, `a suggestion for ${key} is already being written`)
    this.busy.add(lock)
    try {
      const items = (await this.collect(tenantId)).boxes.get(key)?.items.slice(0, PER_REQUEST)
      if (!items?.length) throw new QualityError(400, `there is nothing new to learn from for box ${key}`)
      // rules that already apply here, and ones a person turned down or dropped, so none comes back
      const known = await this.root.forTenant(tenantId).query(
        `select text from memories where (scope = 'node' and scope_ref = $1) or evidence @> $3::jsonb
           or (status = 'approved' and (scope = 'global' or (scope = 'workflow' and scope_ref = $2))) order by created_at desc limit 30`,
        [key, o.workflow, JSON.stringify([{ box: key }])],
      )
      let res
      try {
        res = await this.model.generate({
          model: o.model, system: SYSTEM, temperature: 0.2,
          prompt: [
            `Workflow: ${o.workflow}`,
            `Box: ${o.nodeId}`,
            ...(known.length ? ['', 'Rules it already has, or that a person turned down (do not repeat them):', ...known.map((m) => `- ${m.text}`)] : []),
            '',
            'What people found wrong:',
            ...items.map((x, i) => `${i + 1}. ${x.shown}`),
          ].join('\n'),
          schema: { type: 'object', properties: { rule: { type: 'string' } }, required: ['rule'] },
          meta: { promptKey: `memory-suggestion:${key}`, tenantId },
        })
      } catch (e) {
        throw new QualityError(400, `the model could not be called: ${(e as Error).message}`)
      }
      const parsed = parseModelJson(res)
      if (typeof parsed?.rule !== 'string') throw new QualityError(400, `the model gave no rule${parsed?.error ? `: ${parsed.error}` : ''}`)
      const text = oneLine(parsed.rule)
      if (!text) throw new QualityError(400, 'the model found nothing general to learn from these')
      if (text.length > MAX_RULE) throw new QualityError(400, `the suggested rule is too long (over ${MAX_RULE} characters)`)
      // memories are added to a prompt before its values are filled in, so a rule must not look like a placeholder
      if (text.includes('{{')) throw new QualityError(400, 'the suggested rule contains {{, which a prompt would read as a placeholder')
      if (known.some((m) => same(m.text, text))) throw new QualityError(409, 'the model repeated a rule this box already has or turned down')
      const evidence = items.map((x) => ({ kind: x.kind, id: x.id, runId: x.runId, box: key }))
      const id = await this.memory.propose(tenantId, { scope: 'node', scopeRef: key, text, by: o.by, sourceRunId: items[0].runId, evidence })
      await this.root.forTenant(tenantId).query(`insert into audit_log (tenant_id, actor, action, target) values ($1,$2,'memory.proposed',$3)`, [tenantId, o.by ?? 'system', id])
      return { id, text, corrections: items.filter((x) => x.kind === 'correction').length, fails: items.filter((x) => x.kind === 'label').length }
    } finally {
      this.busy.delete(lock)
    }
  }
}
