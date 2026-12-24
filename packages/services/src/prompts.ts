import { BadRequestError, NotFoundError, newId, renderTemplate } from '@ap/core'
import type { DatabaseRoot, PromptStore, ResolvedPrompt } from '@ap/ports'
import type { MemoryService } from './memory.ts'

export const PROMPT_LABELS = ['draft', 'staging', 'live'] as const

/** What one prompt version did in live runs and on test sets (see `PromptService.metrics`). Rates are 0 to 1, null with no runs. */
export interface PromptVersionMetrics {
  versionId: string
  version: number
  labels: string[]
  note: string | null
  createdBy: string | null
  createdAt: string
  runs: number
  passRate: number | null
  retriesPerRun: number | null
  reviewCorrectionRate: number | null
  handedOff: number
  failed: number
  avgTokens: number | null
  avgCostUsd: number | null
  totalCostUsd: number
  testScore: number | null
  testDeployments: { bundleId: string; workflow: string; labels: string[]; score: number; cases: number; passedCases: number }[]
}
export interface PromptKeyMetrics {
  key: string
  /** Newest version first. */
  versions: PromptVersionMetrics[]
}

export interface PromptVersion {
  id: string
  key: string
  version: number
  text: string
  note?: string | null
  createdBy?: string | null
  createdAt: string
}

/**
 * Prompt store: every edit is a new immutable version, labels (draft, staging, live) point at versions,
 * a customer can have an extra layer, and approved memories are added at resolve time.
 * Resolution order: the version frozen in the run's bundle, plus the customer's layer, plus approved
 * memories, then values filled in. The result lists every version id that went in.
 */
export class PromptService implements PromptStore {
  constructor(private root: DatabaseRoot, private memory?: MemoryService) {}

  async addVersion(tenantId: string, key: string, text: string, o: { by?: string; note?: string; label?: string } = {}): Promise<PromptVersion> {
    const db = this.root.forTenant(tenantId)
    return db.transaction(async (tx) => {
      await tx.query('insert into prompts (tenant_id, key) values ($1,$2) on conflict do nothing', [tenantId, key])
      const [{ n }] = await tx.query('select coalesce(max(version),0)::int as n from prompt_versions where key = $1', [key])
      const id = newId('pv')
      await tx.query('insert into prompt_versions (id, tenant_id, key, version, text, note, created_by) values ($1,$2,$3,$4,$5,$6,$7)', [id, tenantId, key, n + 1, text, o.note ?? null, o.by ?? null])
      const label = o.label ?? (n === 0 ? 'live' : 'draft')
      await tx.query(
        `insert into prompt_labels (tenant_id, key, label, version_id) values ($1,$2,$3,$4) on conflict (tenant_id, key, label) do update set version_id = excluded.version_id`,
        [tenantId, key, label, id],
      )
      await tx.query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'prompt.version',$3,$4::jsonb)`, [tenantId, o.by ?? 'system', key, JSON.stringify({ version: n + 1, label })])
      return { id, key, version: n + 1, text, note: o.note, createdBy: o.by, createdAt: new Date().toISOString() }
    })
  }

  /** Move a label to a version (number or id). Going live is just this. */
  async setLabel(tenantId: string, key: string, label: string, version: number | string, by?: string): Promise<void> {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(typeof version === 'number' ? 'select id from prompt_versions where key = $1 and version = $2' : 'select id from prompt_versions where key = $1 and id = $2', [key, version])
    if (!rows.length) throw new NotFoundError(`prompt ${key} has no version ${version}`)
    await db.query(
      `insert into prompt_labels (tenant_id, key, label, version_id) values ($1,$2,$3,$4) on conflict (tenant_id, key, label) do update set version_id = excluded.version_id`,
      [tenantId, key, label, rows[0].id],
    )
    await db.query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'prompt.label',$3,$4::jsonb)`, [tenantId, by ?? 'system', key, JSON.stringify({ label, version })])
  }

  async versions(tenantId: string, key: string): Promise<(PromptVersion & { labels: string[] })[]> {
    const db = this.root.forTenant(tenantId)
    const vs = await db.query('select id, key, version, text, note, created_by, created_at from prompt_versions where key = $1 order by version desc', [key])
    const ls = await db.query('select label, version_id from prompt_labels where key = $1', [key])
    return vs.map((v) => ({ id: v.id, key: v.key, version: v.version, text: v.text, note: v.note, createdBy: v.created_by, createdAt: new Date(v.created_at).toISOString(), labels: ls.filter((l) => l.version_id === v.id).map((l) => l.label) }))
  }

  async list(tenantId: string) {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(
      `select p.key, p.description, (select max(version) from prompt_versions v where v.key = p.key)::int as latest,
              (select v.version from prompt_labels l join prompt_versions v on v.id = l.version_id where l.key = p.key and l.label = 'live') as live
       from prompts p order by p.key`,
    )
    return rows.map((r) => ({ key: r.key as string, description: r.description as string | null, latest: r.latest as number, live: (r.live ?? null) as number | null }))
  }

  /** Version ids per prompt key, for a bundle's tuning snapshot: the `live` label, or the latest version. */
  async snapshot(tenantId: string, label = 'live'): Promise<Record<string, string>> {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(
      `select p.key, coalesce(
          (select version_id from prompt_labels l where l.key = p.key and l.label = $1),
          (select id from prompt_versions v where v.key = p.key order by version desc limit 1)) as id
       from prompts p`,
      [label],
    )
    return Object.fromEntries(rows.filter((r) => r.id).map((r) => [r.key, r.id]))
  }

  /**
   * How each version of a prompt did, from what runs recorded. For every version of every key (or one key):
   * - `runs`: box visits on live runs that used this version (`node_runs.prompt_versions`, replays left out);
   * - `passRate`: the share that succeeded without a person changing the output: the box finished, did not hand the
   *   work to a person (an exit named `person` or `handoff`), and no review changed a field this box produced;
   * - `retriesPerRun`: tries after the first, per visit;
   * - `reviewCorrectionRate`: the share of those visits where a person changed, in a review, a field this box produced;
   * - `avgTokens`, `avgCostUsd`: per visit, from the recorded model calls (live calls only, so replays at cost 0 do not dilute it);
   * - `testScore`: the test score of the first deployment that pinned this version (where it came in), with every such deployment listed, newest first.
   * Runs are those of the last 90 days. `workflow` narrows them to one workflow. Versions nobody ran are listed with zeros, so a new version shows up at once.
   */
  async metrics(tenantId: string, o: { key?: string; workflow?: string } = {}): Promise<PromptKeyMetrics[]> {
    const db = this.root.forTenant(tenantId)
    const versions = await db.query(
      `select v.id, v.key, v.version, v.note, v.created_by, v.created_at,
              coalesce((select jsonb_agg(l.label order by l.label) from prompt_labels l where l.version_id = v.id), '[]'::jsonb) as labels
       from prompt_versions v where ($1::text is null or v.key = $1) order by v.key, v.version`,
      [o.key ?? null],
    )
    if (!versions.length) return []
    const stats = await db.query(
      `with used as (
         select n.run_id, n.node_id, n.visit, n.status, n.port, n.attempt, n.tokens_in, n.tokens_out, n.cost_usd, coalesce(n.output::text, '') as out, pv.vid
         from node_runs n
         join runs r on r.id = n.run_id and r.mode = 'live' and ($2::text is null or r.workflow = $2) and r.created_at > now() - interval '90 days'
         cross join lateral (select jsonb_array_elements_text(coalesce(n.prompt_versions, '[]'::jsonb)) as vid) pv
         where n.status in ('ok', 'failed')
       ),
       mine as (select u.*, exists (
         -- a person's change counts against a box when a field the person changed is one this box produced
         select 1 from feedback f cross join lateral jsonb_object_keys(case when jsonb_typeof(f.after) = 'object' then f.after else '{}'::jsonb end) k
         where f.run_id = u.run_id and position('"' || k || '":' in u.out) > 0) as corrected from used u join prompt_versions v on v.id = u.vid and ($1::text is null or v.key = $1))
       select vid, count(*)::int as runs,
              count(*) filter (where status = 'ok' and coalesce(port, '') not in ('person', 'handoff') and not corrected)::int as passed,
              coalesce(sum(attempt - 1), 0)::int as retries,
              count(*) filter (where corrected)::int as corrected,
              count(*) filter (where coalesce(port, '') in ('person', 'handoff'))::int as handed_off,
              count(*) filter (where status = 'failed')::int as failed,
              coalesce(avg(tokens_in + tokens_out), 0)::float as avg_tokens,
              coalesce(avg(cost_usd), 0)::float as avg_cost,
              coalesce(sum(cost_usd), 0)::float as total_cost
       from mine group by vid`,
      [o.key ?? null, o.workflow ?? null],
    )
    const byVid = new Map<string, Record<string, any>>(stats.map((r) => [r.vid as string, r]))
    // test scores: deployments that pin a version, newest first, with the mean of their newest result per case
    const bundles = await db.query(
      `select b.id, b.workflow, b.tuning, b.test_score, b.created_at,
              coalesce((select jsonb_agg(l.label order by l.label) from bundle_labels l where l.bundle_id = b.id and l.workflow = b.workflow), '[]'::jsonb) as labels
       from bundles b where ($1::text is null or b.workflow = $1) order by b.created_at desc, b.id desc`,
      [o.workflow ?? null],
    )
    const scored = bundles.filter((b) => b.test_score !== null)
    const results = scored.length
      ? await db.query(
          // the newest result of each case; one that could not be checked is neither passed nor failed
          `select * from (select distinct on (bundle_id, case_id) bundle_id, case_id, score, details->>'status' as status from test_results where bundle_id = any($1::text[]) order by bundle_id, case_id, created_at desc, id desc) x where status is distinct from 'purged'`,
          [scored.map((b) => b.id)],
        )
      : []
    const out = new Map<string, PromptKeyMetrics>()
    for (const v of versions) {
      const st = byVid.get(v.id) ?? {}
      const runs = Number(st?.runs ?? 0)
      const pins = scored.filter((b) => (b.tuning?.prompts ?? {})[v.key] === v.id).map((b) => {
        const rs = results.filter((r) => r.bundle_id === b.id)
        return { bundleId: b.id as string, workflow: b.workflow as string, labels: b.labels as string[], score: Number(b.test_score), cases: rs.length, passedCases: rs.filter((r) => Number(r.score) >= 0.999).length }
      })
      const m: PromptVersionMetrics = {
        versionId: v.id, version: v.version, labels: v.labels, note: v.note ?? null, createdBy: v.created_by ?? null, createdAt: new Date(v.created_at).toISOString(),
        runs,
        passRate: runs ? Number(st.passed) / runs : null,
        retriesPerRun: runs ? Number(st.retries) / runs : null,
        reviewCorrectionRate: runs ? Number(st.corrected) / runs : null,
        handedOff: Number(st?.handed_off ?? 0),
        failed: Number(st?.failed ?? 0),
        avgTokens: runs ? Math.round(Number(st.avg_tokens)) : null,
        avgCostUsd: runs ? Number(st.avg_cost) : null,
        totalCostUsd: Number(st?.total_cost ?? 0),
        // the deployment that first used this version is the one whose score the version should be judged by
        testScore: pins.at(-1)?.score ?? null,
        testDeployments: pins,
      }
      const k: PromptKeyMetrics = out.get(v.key) ?? { key: v.key, versions: [] }
      k.versions.push(m)
      out.set(v.key, k)
    }
    for (const k of out.values()) k.versions.sort((a, b) => b.version - a.version)
    return [...out.values()]
  }

  async setLayer(tenantId: string, key: string, customer: string, text: string, by?: string): Promise<string> {
    const db = this.root.forTenant(tenantId)
    await db.query('update prompt_layers set active = false where key = $1 and customer = $2', [key, customer])
    const id = newId('pl')
    await db.query('insert into prompt_layers (id, tenant_id, key, customer, text, created_by) values ($1,$2,$3,$4,$5,$6)', [id, tenantId, key, customer, text, by ?? null])
    return id
  }

  async layers(tenantId: string, key?: string) {
    const db = this.root.forTenant(tenantId)
    return db.query('select id, key, customer, text, active, created_at from prompt_layers where ($1::text is null or key = $1) order by created_at desc', [key ?? null])
  }

  async resolve(a: Parameters<PromptStore['resolve']>[0]): Promise<ResolvedPrompt> {
    const db = this.root.forTenant(a.tenantId)
    const versions: string[] = []
    let base: string
    if (a.overrideText !== undefined) {
      base = a.overrideText
      versions.push('override')
    } else {
      let rows: any[] = []
      if (a.pinnedVersionId) {
        rows = await db.query('select id, text from prompt_versions where id = $1 and key = $2', [a.pinnedVersionId, a.key])
        if (!rows.length) throw new BadRequestError(`prompt "${a.key}": the version pinned by the bundle (${a.pinnedVersionId}) does not exist`)
      }
      if (!rows.length) rows = await db.query(`select v.id, v.text from prompt_labels l join prompt_versions v on v.id = l.version_id where l.key = $1 and l.label = 'live'`, [a.key])
      if (!rows.length) rows = await db.query('select id, text from prompt_versions where key = $1 order by version desc limit 1', [a.key])
      if (!rows.length) throw new NotFoundError(`prompt "${a.key}" does not exist`)
      base = rows[0].text
      versions.push(rows[0].id)
    }
    let template = base
    if (a.customer) {
      const layer = await db.query('select id, text from prompt_layers where key = $1 and customer = $2 and active', [a.key, a.customer])
      if (layer.length) {
        template += `\n\nExtra instructions for this customer:\n${layer[0].text}`
        versions.push(layer[0].id)
      }
    }
    let memoryIds: string[] = []
    if (this.memory) {
      const mems = await this.memory.forPrompt(a.tenantId, { workflow: a.workflow, nodeId: a.nodeId, customer: a.customer })
      if (mems.length) {
        template += `\n\nThings to remember (approved by a person):\n${mems.map((m) => `- ${m.text}`).join('\n')}`
        memoryIds = mems.map((m) => m.id)
        versions.push(...memoryIds)
      }
    }
    return { key: a.key, template, text: renderTemplate(template, a.vars ?? {}), versions, memoryIds }
  }
}
