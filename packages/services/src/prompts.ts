import { BadRequestError, FatalError, NotFoundError, customerParts, newId, renderTemplate, type CustomerPart } from '@ap/core'
import { recording, type CustomerPin, type Database, type DatabaseRoot, type PromptStore, type ResolvedPrompt } from '@ap/ports'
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

/** What one customer's runs did with a prompt, per version of the customer's own text (null: without one). */
export interface PromptCustomerMetrics {
  customer: string | null
  name: string | null
  textVersion: number | null
  mode: CustomerTextMode | null
  runs: number
  passRate: number
  reviewCorrectionRate: number
  failed: number
  avgCostUsd: number
  totalCostUsd: number
}

/** Over box visits `u` with their output as `out`: did a person change, in a review, a field this box produced? */
const CORRECTED = `exists (
         select 1 from feedback f cross join lateral jsonb_object_keys(case when jsonb_typeof(f.after) = 'object' then f.after else '{}'::jsonb end) k
         where f.run_id = u.run_id and position('"' || k || '":' in u.out) > 0) as corrected`
const OUTCOME = `count(*)::int as runs,
              count(*) filter (where status = 'ok' and coalesce(port, '') not in ('person', 'handoff') and not corrected)::int as passed,
              coalesce(sum(attempt - 1), 0)::int as retries,
              count(*) filter (where corrected)::int as corrected,
              count(*) filter (where coalesce(port, '') in ('person', 'handoff'))::int as handed_off,
              count(*) filter (where status = 'failed')::int as failed,
              coalesce(avg(tokens_in + tokens_out), 0)::float as avg_tokens,
              coalesce(avg(cost_usd), 0)::float as avg_cost,
              coalesce(sum(cost_usd), 0)::float as total_cost`

export interface PromptVersion {
  id: string
  key: string
  version: number
  text: string
  note?: string | null
  createdBy?: string | null
  createdAt: string
}

/** `add`: the customer's text comes after the prompt. `replace`: it is used instead of the prompt. */
export const CUSTOMER_TEXT_MODES = ['add', 'replace'] as const
export type CustomerTextMode = (typeof CUSTOMER_TEXT_MODES)[number]

export interface CustomerTextVersion {
  id: string
  /** Null only for a text written by an earlier version of the app after this one had set the numbers. */
  version: number | null
  text: string
  mode: CustomerTextMode
  note: string | null
  createdBy: string | null
  createdAt: string
  live: boolean
  draft: boolean
  /** A customer value it uses and that is missing stops a live run. False for a text saved before that was so. */
  needsValues: boolean
}
/** The text one customer has for one prompt, with every version of it, newest first. */
export interface CustomerText {
  key: string
  customer: string
  /** From the Customers screen. Null for a customer that is only a name in a call. */
  name: string | null
  live: number | null
  draft: number | null
  versions: CustomerTextVersion[]
}

/** A piece of what the model is sent, by where it comes from. */
/** Who a prompt has no value for. `stops`: their live runs stop at the box; else the place is sent as it is written. */
export interface PromptGap { missing: string[]; stops: boolean }
export interface PromptGaps { customers: (PromptGap & { id: string; name: string })[]; nobody: PromptGap | null }

export interface PreviewPart { source: 'prompt' | 'customer' | 'memory'; version: number | null; pieces: CustomerPart[] }

const ADD_HEAD = '\n\nExtra instructions for this customer:\n'
const MEMORY_HEAD = '\n\nThings to remember (approved by a person):\n'
const memoryLines = (mems: { text: string }[]) => mems.map((m) => `- ${m.text}`).join('\n')

/**
 * Prompt store: every edit is a new immutable version, labels (draft, staging, live) point at versions,
 * a customer can have a text of its own, in versions too, and approved memories are added at resolve time.
 * Resolution order: the version frozen in the run's bundle, plus the customer's text (or that text instead), with the
 * customer's values filled in, plus approved memories, then the box's values. The result lists every version id that went in.
 */
export class PromptService implements PromptStore {
  constructor(private root: DatabaseRoot, private memory?: MemoryService) {}

  async addVersion(tenantId: string, key: string, text: string, o: { by?: string; note?: string; label?: string } = {}): Promise<PromptVersion> {
    const db = this.root.forTenant(tenantId)
    return db.transaction(async (tx) => {
      await tx.query('insert into prompts (tenant_id, key) values ($1,$2) on conflict do nothing', [tenantId, key])
      const [{ n }] = await tx.query('select coalesce(max(version),0)::int as n from prompt_versions where key = $1', [key])
      const id = newId('pv')
      await tx.query('insert into prompt_versions (id, tenant_id, key, version, text, note, created_by, needs_values) values ($1,$2,$3,$4,$5,$6,$7,true)', [id, tenantId, key, n + 1, text, o.note ?? null, o.by ?? null])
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

  async versions(tenantId: string, key: string): Promise<(PromptVersion & { labels: string[]; needsValues: boolean })[]> {
    const db = this.root.forTenant(tenantId)
    const vs = await db.query('select id, key, version, text, note, created_by, created_at, needs_values from prompt_versions where key = $1 order by version desc', [key])
    const ls = await db.query('select label, version_id from prompt_labels where key = $1', [key])
    return vs.map((v) => ({ id: v.id, key: v.key, version: v.version, text: v.text, note: v.note, createdBy: v.created_by, createdAt: new Date(v.created_at).toISOString(), needsValues: v.needs_values, labels: ls.filter((l) => l.version_id === v.id).map((l) => l.label) }))
  }

  async list(tenantId: string) {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query(
      `select p.key, p.description, (select max(version) from prompt_versions v where v.key = p.key)::int as latest,
              (select v.version from prompt_labels l join prompt_versions v on v.id = l.version_id where l.key = p.key and l.label = 'live') as live,
              (select v.version from prompt_labels l join prompt_versions v on v.id = l.version_id where l.key = p.key and l.label = 'draft') as draft,
              (select max(created_at) from prompt_versions v where v.key = p.key) as changed,
              (select count(distinct customer)::int from prompt_layers l where l.key = p.key and (l.active or l.draft)) as customers
       from prompts p order by p.key`,
    )
    return rows.map((r) => ({
      key: r.key as string, description: r.description as string | null, latest: r.latest as number, live: (r.live ?? null) as number | null, draft: (r.draft ?? null) as number | null,
      changedAt: r.changed ? new Date(r.changed).toISOString() : null, customers: r.customers as number,
    }))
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
         cross join lateral (select jsonb_array_elements_text(case when jsonb_typeof(n.prompt_versions) = 'array' then n.prompt_versions else '[]'::jsonb end) as vid) pv
         where n.status in ('ok', 'failed')
       ),
       mine as (select u.*, ${CORRECTED} from used u join prompt_versions v on v.id = u.vid and ($1::text is null or v.key = $1))
       select vid, ${OUTCOME}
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

  /** The same figures as `metrics`, split by customer and by the version of the customer's own text. Live runs of the last 90 days. */
  async customerMetrics(tenantId: string, key: string, o: { workflow?: string } = {}): Promise<PromptCustomerMetrics[]> {
    const rows = await this.root.forTenant(tenantId).query(
      `with used as (
         select n.run_id, n.status, n.port, n.attempt, n.tokens_in, n.tokens_out, n.cost_usd, coalesce(n.output::text, '') as out, r.customer,
                (select l.id from prompt_layers l where l.key = $1 and n.prompt_versions ? l.id limit 1) as text_id
         from node_runs n
         join runs r on r.id = n.run_id and r.mode = 'live' and ($2::text is null or r.workflow = $2) and r.created_at > now() - interval '90 days'
         where n.status in ('ok', 'failed')
           and (exists (select 1 from prompt_versions v where v.key = $1 and n.prompt_versions ? v.id) or exists (select 1 from prompt_layers l where l.key = $1 and n.prompt_versions ? l.id))
       ),
       mine as (select u.*, ${CORRECTED} from used u)
       select m.customer, c.name, l.version, l.mode, ${OUTCOME}
       from mine m left join client_customers c on c.id = m.customer left join prompt_layers l on l.id = m.text_id
       group by m.customer, c.name, l.version, l.mode order by runs desc, m.customer nulls last, l.version desc`,
      [key, o.workflow ?? null],
    )
    return rows.map((r) => ({
      customer: r.customer ?? null, name: r.name ?? null, textVersion: r.version ?? null, mode: r.mode ?? null,
      runs: r.runs, passRate: r.passed / r.runs, reviewCorrectionRate: r.corrected / r.runs, failed: r.failed, avgCostUsd: r.avg_cost, totalCostUsd: r.total_cost,
    }))
  }

  /** One customer's text for one prompt is changed by one person at a time, so numbers and marks stay right. */
  private changeText<T>(tenantId: string, key: string, customer: string, fn: (tx: Database) => Promise<T>): Promise<T> {
    return this.root.forTenant(tenantId).transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`customer-text:${tenantId}:${key}:${customer}`])
      return fn(tx)
    })
  }

  /** A new version of a customer's text. It is the draft until somebody makes it live, or live at once with `live`. */
  async addCustomerText(tenantId: string, key: string, customer: string, t: { text: string; mode?: CustomerTextMode; note?: string; by?: string; live?: boolean }): Promise<{ id: string; version: number; live: boolean }> {
    return this.changeText(tenantId, key, customer, async (tx) => {
      const [{ n }] = await tx.query('select coalesce(max(version), 0)::int as n from prompt_layers where key = $1 and customer = $2', [key, customer])
      const id = newId('pl')
      const live = t.live === true
      await tx.query(`update prompt_layers set draft = false${live ? ', active = false' : ''} where key = $1 and customer = $2 and (draft or active)`, [key, customer])
      await tx.query(
        'insert into prompt_layers (id, tenant_id, key, customer, text, created_by, version, mode, note, active, draft, needs_values) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true)',
        [id, tenantId, key, customer, t.text, t.by ?? null, n + 1, t.mode ?? 'add', t.note?.trim() || null, live, !live],
      )
      await this.auditText(tx, tenantId, t.by, 'prompt.customer.version', key, { customer, version: n + 1, mode: t.mode ?? 'add', live })
      return { id, version: n + 1, live }
    })
  }

  /** Points `live` or `draft` at a version of a customer's text, an earlier one too. Null takes the mark away: no text of their own. */
  async setCustomerLabel(tenantId: string, key: string, customer: string, label: 'live' | 'draft', version: number | null, by?: string): Promise<void> {
    await this.changeText(tenantId, key, customer, async (tx) => {
      const mark = label === 'live' ? 'active' : 'draft'
      let id: string | undefined
      if (version !== null) {
        id = (await tx.query('select id from prompt_layers where key = $1 and customer = $2 and version = $3', [key, customer, version]))[0]?.id
        if (!id) throw new NotFoundError(`customer "${customer}" has no version ${version} of the prompt "${key}"`)
      }
      await tx.query(`update prompt_layers set ${mark} = false where key = $1 and customer = $2 and ${mark}`, [key, customer])
      // a draft that goes live is no longer a draft
      if (id) await tx.query(`update prompt_layers set ${label === 'live' ? 'active = true, draft = false' : 'draft = true'} where id = $1`, [id])
      await this.auditText(tx, tenantId, by, `prompt.customer.${label}`, key, { customer, version })
    })
  }

  private async auditText(tx: Database, tenantId: string, by: string | undefined, action: string, key: string, detail: object) {
    // a customer named by a caller may be an address: hidden here as it is on a run
    const safe = await recording(tx, tenantId)
    await tx.query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)`, [tenantId, by ?? 'system', action, key, safe.json(detail)])
  }

  /** Every text customers have of their own, of one prompt or of one customer. */
  async customerTexts(tenantId: string, o: { key?: string; customer?: string } = {}): Promise<CustomerText[]> {
    const rows = await this.root.forTenant(tenantId).query(
      `select l.id, l.key, l.customer, l.version, l.text, l.mode, l.note, l.active, l.draft, l.created_by, l.created_at, l.needs_values, c.name
       from prompt_layers l left join client_customers c on c.id = l.customer
       where ($1::text is null or l.key = $1) and ($2::text is null or l.customer = $2)
       order by l.key, coalesce(c.name, l.customer), l.customer, l.version desc nulls first, l.created_at desc`,
      [o.key ?? null, o.customer ?? null],
    )
    const out = new Map<string, CustomerText>()
    for (const r of rows) {
      const at = JSON.stringify([r.key, r.customer])
      const t: CustomerText = out.get(at) ?? { key: r.key, customer: r.customer, name: r.name ?? null, live: null, draft: null, versions: [] }
      t.versions.push({ id: r.id, version: r.version, text: r.text, mode: r.mode, note: r.note, createdBy: r.created_by, createdAt: new Date(r.created_at).toISOString(), live: r.active, draft: r.draft, needsValues: r.needs_values })
      if (r.active) t.live = r.version
      if (r.draft) t.draft = r.version
      out.set(at, t)
    }
    return [...out.values()]
  }

  /** Saves a customer's text and makes it live in one step. */
  async setLayer(tenantId: string, key: string, customer: string, text: string, by?: string): Promise<string> {
    return (await this.addCustomerText(tenantId, key, customer, { text, by, live: true })).id
  }

  async layers(tenantId: string, key?: string) {
    const db = this.root.forTenant(tenantId)
    return db.query('select id, key, customer, text, active, created_at, version, mode, note, draft from prompt_layers where ($1::text is null or key = $1) order by created_at desc, version desc nulls first', [key ?? null])
  }

  async pinCustomer(tenantId: string, customer: string, draft: boolean): Promise<CustomerPin> {
    const db = this.root.forTenant(tenantId)
    const [who] = await db.query('select name, vars from client_customers where id = $1', [customer])
    const texts = await db.query(`select distinct on (key) id from prompt_layers where customer = $1 and (active or ($2 and draft)) order by key, ($2 and draft) desc`, [customer, draft])
    return { name: who?.name ?? null, values: who?.vars ?? {}, texts: texts.map((t) => t.id as string) }
  }

  async resolve(a: Parameters<PromptStore['resolve']>[0]): Promise<ResolvedPrompt> {
    const db = this.root.forTenant(a.tenantId)
    const versions: string[] = []
    // the texts in the order the model reads them; `needs`: a value that is missing stops a live run too
    let texts: { text: string; needs: boolean }[]
    if (a.overrideText !== undefined) {
      texts = [{ text: a.overrideText, needs: true }]
      versions.push('override')
    } else {
      let rows: any[] = []
      if (a.pinnedVersionId) {
        rows = await db.query('select id, text, needs_values from prompt_versions where id = $1 and key = $2', [a.pinnedVersionId, a.key])
        if (!rows.length) throw new BadRequestError(`prompt "${a.key}": the version pinned by the bundle (${a.pinnedVersionId}) does not exist`)
      }
      if (!rows.length) rows = await db.query(`select v.id, v.text, v.needs_values from prompt_labels l join prompt_versions v on v.id = l.version_id where l.key = $1 and l.label = 'live'`, [a.key])
      if (!rows.length) rows = await db.query('select id, text, needs_values from prompt_versions where key = $1 order by version desc limit 1', [a.key])
      if (!rows.length) throw new NotFoundError(`prompt "${a.key}" does not exist`)
      texts = [{ text: rows[0].text, needs: rows[0].needs_values }]
      versions.push(rows[0].id)
    }
    const pin = a.customer ? (a.customerPin ?? (await this.pinCustomer(a.tenantId, a.customer, false))) : undefined
    if (pin?.texts.length) {
      const [own] = await db.query('select id, text, mode, needs_values from prompt_layers where id = any($1::text[]) and key = $2 and customer = $3', [pin.texts, a.key, a.customer])
      if (own?.mode === 'replace') {
        // a text typed for a try-out is the one to try, so nothing takes its place
        if (a.overrideText === undefined) {
          texts = [{ text: own.text, needs: own.needs_values }]
          // the prompt itself was not used, so its numbers do not count this run
          versions.splice(0, versions.length, own.id)
        }
      } else if (own) {
        texts.push({ text: ADD_HEAD + own.text, needs: own.needs_values })
        versions.push(own.id)
      }
    }
    // before the box's values are filled in, so a place in a customer's mail is never taken for one of the prompt
    const fill = (values: Record<string, string>) => texts.map((t) => ({ needs: t.needs, parts: customerParts(t.text, values, a.vars) }))
    const lacks = (filled: ReturnType<typeof fill>) => filled.flatMap((t) => t.parts.filter((p) => p.from === 'missing').map((p) => ({ name: p.name!, stops: t.needs || a.strict === true })))
    const held = customerValues(a.customer, pin)
    let filled = fill(held)
    if (a.customerPin && a.customer && lacks(filled).length) {
      // given to the customer after this run began: without this, a run that stopped for it could never be run again
      filled = fill({ ...(await this.pinCustomer(a.tenantId, a.customer, false)).values, ...held })
    }
    const missing = lacks(filled).find((m) => m.stops)
    if (missing) {
      // without the customer's name: the text of an error also goes to logs
      const why = a.customer ? `the customer of this run has no value "${missing.name}"` : 'this run has no customer'
      throw new FatalError(`The prompt "${a.key}" uses {{customer.${missing.name}}}, and ${why}. Give the customer that value, or write what to use without one: {{customer.${missing.name}|...}}.`, 'customer_value_missing')
    }
    let template = filled.flatMap((t) => t.parts.map((p) => p.text)).join('')
    let memoryIds: string[] = []
    if (this.memory) {
      const mems = await this.memory.forPrompt(a.tenantId, { workflow: a.workflow, nodeId: a.nodeId, customer: a.customer })
      if (mems.length) {
        template += MEMORY_HEAD + memoryLines(mems)
        memoryIds = mems.map((m) => m.id)
        versions.push(...memoryIds)
      }
    }
    return { key: a.key, template, text: renderTemplate(template, a.vars ?? {}), versions, memoryIds }
  }

  /**
   * What the model is sent for a customer, taken apart by where each piece comes from. For texts that are not saved yet too.
   * It counts nothing and starts nothing. Places the box fills in (`{{subject}}`) stay as they are.
   */
  async preview(tenantId: string, key: string, o: { text?: string; version?: number; customer?: string; customerText?: { text: string; mode: CustomerTextMode } | null; customerVersion?: number; workflow?: string; nodeId?: string }) {
    const versions = await this.versions(tenantId, key)
    if (!versions.length && o.text === undefined) throw new NotFoundError(`prompt "${key}" does not exist`)
    const wanted = o.version === undefined ? (versions.find((v) => v.labels.includes('live')) ?? versions[0]) : versions.find((v) => v.version === o.version)
    if (!wanted && o.text === undefined) throw new NotFoundError(`prompt ${key} has no version ${o.version}`)
    const pin = o.customer ? await this.pinCustomer(tenantId, o.customer, false) : undefined
    const values = customerValues(o.customer, pin)
    const base = o.text === undefined ? { text: wanted!.text, needsValues: wanted!.needsValues } : { text: o.text, needsValues: true }
    const texts = await this.customerTexts(tenantId, { key })
    let own: OwnText | undefined
    if (o.customer && o.customerText) own = { ...o.customerText, version: null, needsValues: true }
    else if (o.customer && o.customerText === undefined) {
      const t = texts.find((x) => x.customer === o.customer)
      own = t?.versions.find((v) => (o.customerVersion === undefined ? v.live : v.version === o.customerVersion))
      if (!own && o.customerVersion !== undefined) throw new NotFoundError(`customer "${o.customer}" has no version ${o.customerVersion} of the prompt "${key}"`)
    }
    const parts: PreviewPart[] = []
    if (own?.mode !== 'replace') parts.push({ source: 'prompt', version: o.text === undefined ? wanted!.version : null, pieces: customerParts(base.text, values) })
    if (own) parts.push({ source: 'customer', version: own.version, pieces: customerParts((own.mode === 'add' ? ADD_HEAD : '') + own.text, values) })
    const mems = this.memory ? await this.memory.applying(tenantId, { workflow: o.workflow, nodeId: o.nodeId, customer: o.customer }) : []
    if (mems.length) parts.push({ source: 'memory', version: null, pieces: [{ from: 'text', text: MEMORY_HEAD + memoryLines(mems) }] })
    const gap = gapOf(base, own, values)
    return { key, customer: o.customer ?? null, customerName: pin?.name ?? null, parts, missing: gap?.missing ?? [], stops: gap?.stops ?? false, gaps: await this.gaps(tenantId, base, texts) }
  }

  /** Which customers, with the text of their own that is live, lack a value for a prompt, and whether a message without a customer does. */
  private async gaps(tenantId: string, base: OwnBase, texts: CustomerText[]): Promise<PromptGaps> {
    const rows = await this.root.forTenant(tenantId).query('select id, name, vars from client_customers where active order by lower(name), id')
    return {
      customers: rows.flatMap((r) => {
        const own = texts.find((t) => t.customer === r.id)?.versions.find((v) => v.live)
        const gap = gapOf(base, own, { ...r.vars, name: r.name })
        return gap ? [{ id: r.id as string, name: r.name as string, ...gap }] : []
      }),
      nobody: gapOf(base, undefined, {}) ?? null,
    }
  }
}

type OwnBase = { text: string; needsValues: boolean }
type OwnText = OwnBase & { mode: CustomerTextMode; version: number | null }

function gapOf(base: OwnBase, own: (OwnBase & { mode: CustomerTextMode }) | undefined, values: Record<string, string>): PromptGap | undefined {
  const lack = [...(own?.mode === 'replace' ? [] : [base]), ...(own ? [own] : [])]
    .map((t) => ({ needs: t.needsValues, names: customerParts(t.text, values).filter((p) => p.from === 'missing').map((p) => p.name!) }))
    .filter((t) => t.names.length)
  return lack.length ? { missing: [...new Set(lack.flatMap((t) => t.names))], stops: lack.some((t) => t.needs) } : undefined
}

/** `{{customer.name}}` is the name on the Customers screen, or the id a caller gave. */
const customerValues = (customer: string | undefined, pin: CustomerPin | undefined): Record<string, string> =>
  customer ? { ...(pin?.values ?? {}), name: pin?.name ?? customer } : {}
