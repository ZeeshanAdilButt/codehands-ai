import { recording } from '@ap/ports'
import { BadRequestError, ConflictError, NotFoundError, newId, bundleCodeHash, stableHash, type BundleCode, type WorkflowIR } from '@ap/core'
import type { DatabaseRoot, TuningSnapshot } from '@ap/ports'
import type { PromptService } from './prompts.ts'

export const BUNDLE_LABELS = ['draft', 'staging', 'live', 'canary'] as const
export type BundleLabel = (typeof BUNDLE_LABELS)[number]

export interface BundleRecord {
  id: string
  workflow: string
  ir: WorkflowIR
  tuning: TuningSnapshot
  codeRef?: string | null
  /** The deployment's own components. Only `get` reads them: a list of deployments does not need their code. */
  code?: BundleCode | null
  codeHash?: string | null
  testScore?: number | null
  createdBy?: string | null
  createdAt: string
}

/**
 * A deployment is an immutable bundle: the compiled workflow, a code reference (commit) and a frozen
 * tuning snapshot (prompt versions, per-box config). Labels point at bundles; going live moves a label,
 * rolling back moves it to the previous bundle. Runs are pinned to the bundle they started on.
 */
/**
 * Checks a bundle against the components its workspace may use. Services do not import the compiler, so the app passes it in.
 * Throws a BadRequestError that lists every problem. `label` is the label the bundle is about to get:
 * a draft may still have boxes with no component ("needs code"); staging, live and canary may not.
 */
export type BundleValidator = (b: { tenantId: string; workflow: string; ir: WorkflowIR; tuning: TuningSnapshot; codeRef?: string | null; code?: BundleCode | null; codeHash?: string | null }, label: BundleLabel) => void | Promise<void>

export class DeploymentService {
  constructor(private root: DatabaseRoot, private prompts: PromptService, private validate: BundleValidator = () => {}, /** What new deployments of a workspace run with (see `TuningSnapshot.runWith`). Only a console on the owner's computer has one. */ readonly runWith: (tenantId: string) => string | undefined = () => undefined) {}

  /** `tuning.runWith` null means practice answers on purpose; left out, the workspace's present choice is taken. */
  async createBundle(tenantId: string, b: { workflow: string; ir: WorkflowIR; codeRef?: string; code?: BundleCode | null; tuning?: Partial<Omit<TuningSnapshot, 'runWith'>> & { runWith?: string | null }; by?: string; promptLabel?: string }): Promise<BundleRecord> {
    const runWith = b.tuning?.runWith === undefined ? this.runWith(tenantId) : b.tuning.runWith
    const tuning: TuningSnapshot = {
      prompts: b.tuning?.prompts ?? (await this.prompts.snapshot(tenantId, b.promptLabel ?? 'live')),
      nodeConfig: b.tuning?.nodeConfig ?? {},
      ...(runWith ? { runWith } : {}),
    }
    const codeHash = b.code ? bundleCodeHash(b.code) : null
    await this.validate({ tenantId, workflow: b.workflow, ir: b.ir, tuning, codeRef: b.codeRef, code: b.code, codeHash }, 'draft')
    const id = `bnd_${stableHash({ ir: b.ir, tuning, codeRef: b.codeRef, codeHash, at: Date.now(), r: Math.random() }).slice(0, 16)}`
    await this.root.forTenant(tenantId).query(
      'insert into bundles (id, tenant_id, workflow, ir, code_ref, tuning, created_by, code, code_hash) values ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8::jsonb,$9)',
      [id, tenantId, b.workflow, JSON.stringify(b.ir), b.codeRef ?? null, JSON.stringify(tuning), b.by ?? null, b.code ? JSON.stringify(b.code) : null, codeHash],
    )
    await this.audit(tenantId, b.by, 'bundle.created', id, { workflow: b.workflow })
    return (await this.get(tenantId, id))!
  }

  /** A prompt or setting change: a new bundle that reuses the same workflow and code with a new snapshot. What it runs with stays, unless the change is about that. */
  async retune(tenantId: string, baseBundleId: string, changes: { prompts?: Record<string, string>; nodeConfig?: Record<string, Record<string, unknown>>; runWith?: string | null }, by?: string): Promise<BundleRecord> {
    const base = await this.get(tenantId, baseBundleId)
    if (!base) throw new NotFoundError(`bundle ${baseBundleId} not found`)
    return this.createBundle(tenantId, {
      workflow: base.workflow, ir: base.ir, codeRef: base.codeRef ?? undefined, code: base.code, by,
      tuning: { prompts: { ...base.tuning.prompts, ...(changes.prompts ?? {}) }, nodeConfig: { ...base.tuning.nodeConfig, ...(changes.nodeConfig ?? {}) }, runWith: changes.runWith === undefined ? base.tuning.runWith ?? null : changes.runWith },
    })
  }

  /** What each labelled deployment runs with now. `from`: only these labels. */
  async labelled(tenantId: string, from: readonly BundleLabel[]): Promise<{ workflow: string; label: BundleLabel; bundleId: string; splitPercent: number; runWith: string | null; ir: WorkflowIR; nodeConfig: TuningSnapshot['nodeConfig'] }[]> {
    const rows = await this.root.forTenant(tenantId).query('select l.workflow, l.label, l.split_percent, b.id, b.ir, b.tuning from bundle_labels l join bundles b on b.id = l.bundle_id where l.label = any($1::text[]) order by l.workflow, l.label', [from])
    return rows.map((r) => ({ workflow: r.workflow, label: r.label, bundleId: r.id, splitPercent: r.split_percent, runWith: r.tuning?.runWith ?? null, ir: r.ir, nodeConfig: r.tuning?.nodeConfig ?? {} }))
  }

  /**
   * Puts the given labels of these workflows on a copy of their deployment that runs with something else. Nothing else
   * about them changes, and Roll back undoes it. One that cannot be moved keeps what it has and is named with the reason.
   */
  async runLabelsWith(tenantId: string, labels: readonly BundleLabel[], runWith: string | null, o: { by?: string; workflows?: string[] } = {}): Promise<{ moved: string[]; failed: { workflow: string; error: string }[] }> {
    const moved = new Set<string>()
    const failed: { workflow: string; error: string }[] = []
    const copies = new Map<string, string>()
    for (const l of await this.labelled(tenantId, labels)) {
      if (l.runWith === runWith || (o.workflows && !o.workflows.includes(l.workflow))) continue
      try {
        // two labels on one deployment stay on one
        const id = copies.get(l.bundleId) ?? (await this.retune(tenantId, l.bundleId, { runWith }, o.by)).id
        copies.set(l.bundleId, id)
        await this.setLabel(tenantId, l.workflow, l.label, id, { by: o.by, splitPercent: l.splitPercent })
        moved.add(l.workflow)
      } catch (e) {
        failed.push({ workflow: l.workflow, error: (e as Error).message })
      }
    }
    return { moved: [...moved], failed }
  }

  async get(tenantId: string, id: string): Promise<BundleRecord | undefined> {
    const r = (await this.root.forTenant(tenantId).query('select * from bundles where id = $1', [id]))[0]
    return r && { ...this.toRecord(r), code: r.code, codeHash: r.code_hash }
  }

  private toRecord(r: any): BundleRecord {
    return { id: r.id, workflow: r.workflow, ir: r.ir, tuning: r.tuning, codeRef: r.code_ref, testScore: r.test_score, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString() }
  }

  async list(tenantId: string, workflow?: string) {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query('select id, workflow, ir, tuning, code_ref, test_score, created_by, created_at from bundles where ($1::text is null or workflow = $1) order by created_at desc', [workflow ?? null])
    const labels = await db.query('select workflow, label, bundle_id, split_percent from bundle_labels')
    return rows.map((r) => ({ ...this.toRecord(r), labels: labels.filter((l) => l.bundle_id === r.id).map((l) => l.label as string) }))
  }

  async labels(tenantId: string, workflow: string): Promise<Record<string, { bundleId: string; splitPercent: number }>> {
    const rows = await this.root.forTenant(tenantId).query('select label, bundle_id, split_percent from bundle_labels where workflow = $1', [workflow])
    return Object.fromEntries(rows.map((r) => [r.label, { bundleId: r.bundle_id, splitPercent: r.split_percent }]))
  }

  async setLabel(tenantId: string, workflow: string, label: BundleLabel, bundleId: string, o: { by?: string; splitPercent?: number; kind?: 'set' | 'rollback' } = {}): Promise<void> {
    if (!BUNDLE_LABELS.includes(label)) throw new BadRequestError(`unknown label ${label}`)
    if (label === 'canary' && o.splitPercent === undefined) throw new BadRequestError('a canary needs a splitPercent: the share of live runs it gets')
    const b = await this.get(tenantId, bundleId)
    if (!b) throw new NotFoundError(`bundle ${bundleId} not found`)
    if (b.workflow !== workflow) throw new ConflictError(`bundle ${bundleId} is not a bundle of ${workflow}`)
    // a rollback must always work, even when the library has changed since; everything else is checked
    if (o.kind !== 'rollback') await this.validate({ tenantId, workflow, ir: b.ir, tuning: b.tuning, codeRef: b.codeRef, code: b.code, codeHash: b.codeHash }, label)
    const db = this.root.forTenant(tenantId)
    await db.transaction(async (tx) => {
      const prev = await tx.query('select bundle_id from bundle_labels where workflow = $1 and label = $2', [workflow, label])
      await tx.query(
        `insert into bundle_labels (tenant_id, workflow, label, bundle_id, split_percent) values ($1,$2,$3,$4,$5)
         on conflict (tenant_id, workflow, label) do update set bundle_id = excluded.bundle_id, split_percent = excluded.split_percent`,
        [tenantId, workflow, label, bundleId, o.splitPercent ?? 100],
      )
      await tx.query('insert into label_history (tenant_id, workflow, label, bundle_id, previous_bundle_id, by, kind) values ($1,$2,$3,$4,$5,$6,$7)', [tenantId, workflow, label, bundleId, prev[0]?.bundle_id ?? null, o.by ?? null, o.kind ?? 'set'])
    })
    await this.audit(tenantId, o.by, `label.${label}`, bundleId, { workflow })
  }

  /** Move `live` (or another label) to a bundle. Optional gate: the bundle's test score must reach a minimum. */
  async promote(tenantId: string, workflow: string, bundleId: string, to: BundleLabel = 'live', o: { by?: string; minScore?: number; splitPercent?: number } = {}) {
    if (o.minScore !== undefined) {
      const b = await this.get(tenantId, bundleId)
      if (b?.testScore == null) throw new ConflictError(`bundle ${bundleId} has no test score; score it before promoting`)
      if (b.testScore < o.minScore) throw new ConflictError(`bundle ${bundleId} scored ${b.testScore.toFixed(2)}, below the required ${o.minScore}`)
    }
    await this.setLabel(tenantId, workflow, to, bundleId, o)
  }

  /**
   * Point the label back at the bundle that was on it before the current one was put there. It walks back one
   * step each time and stops at the first bundle ever labelled; it never flips between a good and a bad bundle.
   */
  async rollback(tenantId: string, workflow: string, label: BundleLabel = 'live', by?: string): Promise<string> {
    const db = this.root.forTenant(tenantId)
    const curRow = (await db.query('select bundle_id, split_percent from bundle_labels where workflow = $1 and label = $2', [workflow, label]))[0]
    const cur = curRow?.bundle_id
    const rows = cur ? await db.query(`select previous_bundle_id from label_history where workflow = $1 and label = $2 and bundle_id = $3 and kind = 'set' and previous_bundle_id is distinct from bundle_id order by id desc limit 1`, [workflow, label, cur]) : []
    const prev = rows[0]?.previous_bundle_id
    if (!prev) throw new ConflictError(`nothing to roll back: label ${label} of ${workflow} has no earlier bundle`)
    await this.setLabel(tenantId, workflow, label, prev, { by, kind: 'rollback', splitPercent: curRow.split_percent })
    await this.audit(tenantId, by, 'rollback', prev, { workflow, label, from: cur })
    return prev
  }

  async setTestScore(tenantId: string, bundleId: string, score: number) {
    await this.root.forTenant(tenantId).query('update bundles set test_score = $2 where id = $1', [bundleId, score])
  }

  /** Every workflow label that has a box of this component, with the boxes (shown before a shared component is changed). */
  async usage(tenantId: string, use: string): Promise<{ workflow: string; label: string; bundleId: string; nodeIds: string[] }[]> {
    const rows = await this.root.forTenant(tenantId).query('select l.workflow, l.label, b.id, b.ir from bundle_labels l join bundles b on b.id = l.bundle_id order by l.workflow, l.label')
    return rows
      .map((r) => ({ workflow: r.workflow as string, label: r.label as string, bundleId: r.id as string, nodeIds: Object.entries((r.ir as WorkflowIR).nodes).filter(([, n]) => n.use === use).map(([id]) => id) }))
      .filter((u) => u.nodeIds.length)
  }

  /** What changed between two bundles of a workflow: boxes, arrows, per-box settings, prompt texts and custom code. */
  async compare(tenantId: string, workflow: string, fromId: string, toId: string) {
    const [a, b] = [await this.get(tenantId, fromId), await this.get(tenantId, toId)]
    for (const [id, x] of [[fromId, a], [toId, b]] as const) {
      if (!x) throw new NotFoundError(`bundle ${id} not found`)
      if (x.workflow !== workflow) throw new ConflictError(`bundle ${id} is not a bundle of ${workflow}`)
    }
    const A = a!
    const B = b!
    const same = (x: unknown, y: unknown) => JSON.stringify(x) === JSON.stringify(y)
    const ids = [...new Set([...Object.keys(A.ir.nodes), ...Object.keys(B.ir.nodes)])]
    const nodes = {
      added: ids.filter((i) => !A.ir.nodes[i] && B.ir.nodes[i]),
      removed: ids.filter((i) => A.ir.nodes[i] && !B.ir.nodes[i]),
      changed: ids.filter((i) => A.ir.nodes[i] && B.ir.nodes[i] && !same(A.ir.nodes[i], B.ir.nodes[i])).map((i) => ({ id: i, from: A.ir.nodes[i], to: B.ir.nodes[i] })),
    }
    const edge = (e: { from: string; port: string; to: string }) => `${e.from}.${e.port} -> ${e.to}`
    const ea = A.ir.edges.map(edge)
    const eb = B.ir.edges.map(edge)
    const keys = [...new Set([...Object.keys(A.tuning.prompts), ...Object.keys(B.tuning.prompts)])]
    const versionIds = keys.flatMap((k) => [A.tuning.prompts[k], B.tuning.prompts[k]]).filter(Boolean)
    const vs = versionIds.length ? await this.root.forTenant(tenantId).query('select id, key, version, text from prompt_versions where id = any($1::text[])', [versionIds]) : []
    const ver = (id?: string) => {
      const v = vs.find((x) => x.id === id)
      return v ? { versionId: v.id as string, version: v.version as number, text: v.text as string } : null
    }
    const prompts = keys.filter((k) => A.tuning.prompts[k] !== B.tuning.prompts[k]).map((k) => ({ key: k, from: ver(A.tuning.prompts[k]), to: ver(B.tuning.prompts[k]) }))
    const boxes = [...new Set([...Object.keys(A.tuning.nodeConfig), ...Object.keys(B.tuning.nodeConfig)])]
    const nodeConfig = boxes.filter((n) => !same(A.tuning.nodeConfig[n], B.tuning.nodeConfig[n])).map((n) => ({ nodeId: n, from: A.tuning.nodeConfig[n] ?? {}, to: B.tuning.nodeConfig[n] ?? {} }))
    const [fa, fb] = [A.code?.files ?? {}, B.code?.files ?? {}]
    const code = [...new Set([...Object.keys(fa), ...Object.keys(fb)])].filter((f) => fa[f] !== fb[f]).sort().map((f) => ({ file: f, from: fa[f] ?? null, to: fb[f] ?? null }))
    const runWith = A.tuning.runWith === B.tuning.runWith ? null : { from: A.tuning.runWith ?? null, to: B.tuning.runWith ?? null }
    return { runWith, from: { id: A.id, testScore: A.testScore }, to: { id: B.id, testScore: B.testScore }, nodes, edges: { added: eb.filter((e) => !ea.includes(e)), removed: ea.filter((e) => !eb.includes(e)) }, prompts, nodeConfig, code }
  }

  /** Which bundle a new run goes to. `live` can send a share of runs to `canary` (split rollout). */
  async resolveLabel(tenantId: string, workflow: string, label: string, runId: string): Promise<BundleRecord | undefined> {
    const labels = await this.labels(tenantId, workflow)
    let pick = labels[label]
    if (label === 'live' && labels.canary) {
      const bucket = parseInt(stableHash(runId).slice(0, 6), 16) % 100
      if (bucket < labels.canary.splitPercent) pick = labels.canary
    }
    return pick ? this.get(tenantId, pick.bundleId) : undefined
  }

  private async audit(tenantId: string, actor: string | undefined, action: string, target: string, detail: object) {
    const safe = await recording(this.root.forTenant(tenantId), tenantId)
    await this.root.forTenant(tenantId).query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)`, [tenantId, actor ?? 'system', action, target, safe.json(detail)])
  }
}

export { newId }
