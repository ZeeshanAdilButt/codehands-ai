import { NotFoundError, newId } from '@ap/core'
import type { Clock, DatabaseRoot, Http, Vault, WritableVault } from '@ap/ports'
import type { DeploymentService } from '@ap/services'
import type { CostService } from './costs.ts'
import { QualityError, iso } from './util.ts'

export const ALERT_TYPES = ['success_drop', 'time_doubling', 'review_waiting', 'connection_failures', 'budget'] as const
export type AlertType = (typeof ALERT_TYPES)[number]

export type Channel = { kind: 'console' } | { kind: 'email'; to: string[] } | { kind: 'slack'; url?: string }

/** Sends one email. The platform has no real mail sender yet; `MemoryMailer` keeps what would have been sent. */
export interface Mailer {
  send(m: { to: string[]; subject: string; body: string }): Promise<void>
}
export class MemoryMailer implements Mailer {
  outbox: { to: string[]; subject: string; body: string }[] = []
  async send(m: { to: string[]; subject: string; body: string }) {
    this.outbox.push(m)
  }
}

export interface Breach {
  type: AlertType
  workflow: string | null
  /** Stable per cause, so the same problem inside the cool-down fires once. */
  key: string
  message: string
  detail: Record<string, unknown>
  /** For rollback: the bundle that is live and misbehaving. */
  badBundleId?: string
}

const DEFAULTS: Record<AlertType, Record<string, number>> = {
  success_drop: { dropPoints: 5, minRuns: 5 },
  time_doubling: { factor: 2, minRuns: 5 },
  review_waiting: { hours: 24 },
  connection_failures: { count: 3, windowMinutes: 60 },
  budget: {},
}

export interface AlertRuleInput {
  workflow?: string
  type: AlertType
  params?: Record<string, number>
  channels?: Channel[]
  /** Off unless set. Only success_drop and time_doubling can roll back, and only the live label. */
  autoRollback?: boolean
  cooldownMinutes?: number
  enabled?: boolean
  by?: string
}

export function validateChannels(chs: Channel[]): Channel[] {
  for (const c of chs) {
    if (c.kind === 'email') {
      if (!c.to?.length || c.to.some((a) => !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(a))) throw new QualityError(400, 'an email channel needs a list of valid addresses in "to"')
    } else if (c.kind === 'slack') {
      // without a url the rule posts to the workspace's saved webhook (review notices)
      if (c.url !== undefined && !/^https:\/\//.test(c.url)) throw new QualityError(400, 'a slack channel needs an https webhook url, or none to use the saved one')
    } else if (c.kind !== 'console') throw new QualityError(400, `unknown channel ${(c as any).kind}`)
  }
  return chs
}

/** As a rule is kept: a Slack address is in the vault, the row says where and which host it is. */
type StoredChannel = Channel | { kind: 'slack'; ref: string; origin: string }

/** Webhook urls are secrets; the API never gives the whole thing back. */
export function maskChannels(chs: StoredChannel[]): Channel[] {
  return chs.map((c) => {
    if (c.kind !== 'slack') return c
    const origin = 'ref' in c ? c.origin : c.url && new URL(c.url).origin
    return origin ? { kind: 'slack', url: `${origin}/...` } : { kind: 'slack' }
  })
}

const refsOf = (chs: StoredChannel[]) => chs.flatMap((c) => (c.kind === 'slack' && 'ref' in c ? [c.ref] : []))

/**
 * Alert rules on the rollups. `evaluate` checks every enabled rule, stores a fired alert (the console list), sends it to the
 * rule's channels (console, email, Slack webhook) and, only when the rule asks for it, rolls the live bundle back. A rule
 * stays quiet for its cool-down after firing on the same cause. Rollback is off by default and is written to the audit log.
 */
export class AlertService {
  constructor(
    private root: DatabaseRoot,
    private deps: { deployments: DeploymentService; costs?: CostService; mailer?: Mailer; http?: Http; clock?: Clock; slackWebhook?: (tenantId: string) => Promise<string | undefined>; vault?: Vault },
  ) {}

  private get clock(): Clock {
    return this.deps.clock ?? { now: () => new Date() }
  }

  private writable(): WritableVault | undefined {
    const v = this.deps.vault as WritableVault | undefined
    return typeof v?.set === 'function' ? v : undefined
  }

  /**
   * The channels as they are written to the database: each new Slack address goes to the vault. Only the fields a channel
   * has are kept, so a caller cannot name a secret of its own choosing. The shown form of a saved address keeps it.
   */
  private async seal(tenantId: string, chs: Channel[], before: StoredChannel[] = []): Promise<StoredChannel[]> {
    validateChannels(chs)
    const out: StoredChannel[] = []
    for (const c of chs) {
      if (c.kind === 'console') out.push({ kind: 'console' })
      else if (c.kind === 'email') out.push({ kind: 'email', to: c.to })
      else if (!c.url) out.push({ kind: 'slack' })
      else if (c.url.endsWith('/...')) {
        const same = before.find((b) => b.kind === 'slack' && 'ref' in b && `${b.origin}/...` === c.url)
        if (!same) throw new QualityError(400, 'give the whole Slack webhook address; the shortened form is only for showing it')
        out.push(same)
      } else {
        const vault = this.writable()
        if (!vault) throw new QualityError(400, 'this server cannot store secrets, so leave "url" out of the slack channel: the rule then posts to the webhook set up for review notices, which can come from an environment variable')
        // three parts, not four: a connection's own secret is ws/<workspace>/<name>/<env>, so none can name this one
        const ref = `ws/${tenantId}/alert-slack-${newId('hook')}`
        await vault.set(ref, c.url)
        out.push({ kind: 'slack', ref, origin: new URL(c.url).origin })
      }
    }
    return out
  }

  private async forget(refs: string[]) {
    for (const ref of refs) await this.writable()?.delete(ref)
  }

  /** Moves addresses saved in plain text by an earlier version into the vault. Run on start; safe to run again. */
  async hideStoredWebhooks(tenantId: string): Promise<number> {
    const db = this.root.forTenant(tenantId)
    let moved = 0
    for (const r of await db.query('select id, channels from alert_rules')) {
      const chs = r.channels as StoredChannel[]
      if (!chs.some((c) => c.kind === 'slack' && 'url' in c && c.url)) continue
      const next: StoredChannel[] = []
      // one by one: a channel already moved is kept as it is
      for (const c of chs) next.push(...(c.kind === 'slack' && 'url' in c && c.url ? await this.seal(tenantId, [c]) : [c]))
      await db.query('update alert_rules set channels = $2::jsonb where id = $1', [r.id, JSON.stringify(next)])
      moved++
    }
    return moved
  }

  async createRule(tenantId: string, r: AlertRuleInput): Promise<string> {
    if (!ALERT_TYPES.includes(r.type)) throw new QualityError(400, `unknown alert type ${r.type}; use one of ${ALERT_TYPES.join(', ')}`)
    if (r.autoRollback && r.type !== 'success_drop' && r.type !== 'time_doubling') throw new QualityError(400, 'only success_drop and time_doubling rules can roll back a bundle')
    if (r.autoRollback && !r.workflow) throw new QualityError(400, 'an automatic rollback rule must name its workflow')
    const id = newId('ar')
    await this.root.forTenant(tenantId).query(
      'insert into alert_rules (tenant_id, id, workflow, type, params, channels, auto_rollback, enabled, cooldown_minutes, created_by) values ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10)',
      [tenantId, id, r.workflow ?? '*', r.type, JSON.stringify(r.params ?? {}), JSON.stringify(await this.seal(tenantId, r.channels ?? [{ kind: 'console' }])), r.autoRollback ?? false, r.enabled ?? true, r.cooldownMinutes ?? 60, r.by ?? null],
    )
    return id
  }

  async updateRule(tenantId: string, id: string, p: Partial<Omit<AlertRuleInput, 'type' | 'by'>>): Promise<void> {
    const db = this.root.forTenant(tenantId)
    const cur = (await db.query('select * from alert_rules where id = $1', [id]))[0]
    if (!cur) throw new NotFoundError(`alert rule ${id} not found`)
    const auto = p.autoRollback ?? cur.auto_rollback
    const workflow = p.workflow ?? cur.workflow
    if (auto && cur.type !== 'success_drop' && cur.type !== 'time_doubling') throw new QualityError(400, 'only success_drop and time_doubling rules can roll back a bundle')
    if (auto && workflow === '*') throw new QualityError(400, 'an automatic rollback rule must name its workflow')
    const channels = p.channels ? await this.seal(tenantId, p.channels, cur.channels) : (cur.channels as StoredChannel[])
    await db.query(
      'update alert_rules set workflow = $2, params = $3::jsonb, channels = $4::jsonb, auto_rollback = $5, enabled = $6, cooldown_minutes = $7 where id = $1',
      [id, workflow, JSON.stringify(p.params ?? cur.params), JSON.stringify(channels), auto, p.enabled ?? cur.enabled, p.cooldownMinutes ?? cur.cooldown_minutes],
    )
    await this.forget(refsOf(cur.channels).filter((r) => !refsOf(channels).includes(r)))
  }

  async removeRule(tenantId: string, id: string): Promise<void> {
    const [gone] = await this.root.forTenant(tenantId).query('delete from alert_rules where id = $1 returning channels', [id])
    if (!gone) throw new NotFoundError(`alert rule ${id} not found`)
    await this.forget(refsOf(gone.channels))
  }

  async rules(tenantId: string) {
    const rows = await this.root.forTenant(tenantId).query('select * from alert_rules order by created_at')
    return rows.map((r) => ({ id: r.id as string, workflow: r.workflow as string, type: r.type as AlertType, params: { ...DEFAULTS[r.type as AlertType], ...r.params }, channels: maskChannels(r.channels), autoRollback: r.auto_rollback as boolean, enabled: r.enabled as boolean, cooldownMinutes: r.cooldown_minutes as number }))
  }

  /** Puts something the server itself noticed on the alert list. No rule is behind it, so it is only shown there. */
  async raise(tenantId: string, a: { type: string; workflow?: string; key: string; message: string; detail?: unknown }): Promise<void> {
    await this.root.forTenant(tenantId).query(
      `insert into alerts (tenant_id, id, rule_id, type, workflow, alert_key, message, detail, fired_at) values ($1,$2,'',$3,$4,$5,$6,$7::jsonb,$8)`,
      [tenantId, newId('al'), a.type, a.workflow ?? null, a.key, a.message, JSON.stringify(a.detail ?? {}), this.clock.now().toISOString()],
    )
  }

  async list(tenantId: string, f: { open?: boolean; limit?: number } = {}) {
    const rows = await this.root.forTenant(tenantId).query('select * from alerts where ($1::boolean is not true or not acknowledged) order by fired_at desc limit $2', [f.open ?? null, f.limit ?? 100])
    return rows.map((a) => ({ id: a.id as string, ruleId: a.rule_id as string, type: a.type as AlertType, workflow: a.workflow as string | null, message: a.message as string, detail: a.detail, delivery: a.delivery, rolledBackTo: a.rolled_back_to as string | null, acknowledged: a.acknowledged as boolean, firedAt: iso(a.fired_at)! }))
  }

  async acknowledge(tenantId: string, id: string): Promise<void> {
    if (!(await this.root.forTenant(tenantId).query('update alerts set acknowledged = true where id = $1 returning id', [id])).length) throw new NotFoundError(`alert ${id} not found`)
  }

  // ---- checks: each one returns the breaches for a rule ----

  private async successDrop(tenantId: string, workflow: string, p: Record<string, number>): Promise<Breach[]> {
    const db = this.root.forTenant(tenantId)
    const live = (await db.query(`select bundle_id from bundle_labels where workflow = $1 and label = 'live'`, [workflow]))[0]?.bundle_id as string | undefined
    if (!live) return []
    const prev = (await db.query(`select previous_bundle_id from label_history where workflow = $1 and label = 'live' and bundle_id = $2 and previous_bundle_id is distinct from bundle_id order by id desc limit 1`, [workflow, live]))[0]?.previous_bundle_id as string | undefined
    if (!prev) return []
    const rate = async (b: string) => {
      const r = (await db.query(`select count(*) filter (where status = 'finished')::int as ok, count(*) filter (where status in ('finished','failed'))::int as done from (select status from runs where bundle_id = $1 and mode = 'live' and status in ('finished','failed') order by created_at desc limit 500) newest`, [b]))[0]
      return { rate: r.done ? (r.ok as number) / (r.done as number) : null, done: r.done as number }
    }
    const [cur, before] = [await rate(live), await rate(prev)]
    if (cur.rate === null || before.rate === null || cur.done < p.minRuns || before.done < p.minRuns) return []
    if (before.rate - cur.rate < p.dropPoints / 100) return []
    return [{
      type: 'success_drop', workflow, key: `${workflow}:${live}`, badBundleId: live,
      message: `${workflow}: success is ${(cur.rate * 100).toFixed(0)}% on the live bundle (${cur.done} runs) against ${(before.rate * 100).toFixed(0)}% on the previous one (${before.done} runs)`,
      detail: { liveBundleId: live, previousBundleId: prev, liveRate: cur.rate, previousRate: before.rate },
    }]
  }

  private async timeDoubling(tenantId: string, workflow: string, p: Record<string, number>): Promise<Breach[]> {
    const db = this.root.forTenant(tenantId)
    const live = (await db.query(`select bundle_id from bundle_labels where workflow = $1 and label = 'live'`, [workflow]))[0]?.bundle_id as string | undefined
    if (!live) return []
    const prev = (await db.query(`select previous_bundle_id from label_history where workflow = $1 and label = 'live' and bundle_id = $2 and previous_bundle_id is distinct from bundle_id order by id desc limit 1`, [workflow, live]))[0]?.previous_bundle_id as string | undefined
    if (!prev) return []
    const avg = async (b: string) => db.query(`select node_id, sum(ok)::int as ok, (sum(ms_total) / nullif(sum(ok),0))::float as ms from rollups_hourly where workflow = $1 and bundle_id = $2 group by node_id`, [workflow, b])
    const [now, before] = [await avg(live), await avg(prev)]
    const out: Breach[] = []
    for (const n of now) {
      const o = before.find((x) => x.node_id === n.node_id)
      if (!o || !n.ms || !o.ms || n.ok < p.minRuns || o.ok < p.minRuns) continue
      if (n.ms >= o.ms * p.factor) {
        out.push({
          type: 'time_doubling', workflow, key: `${workflow}:${n.node_id}:${live}`, badBundleId: live,
          message: `${workflow}: step "${n.node_id}" now takes ${Math.round(n.ms)} ms on average, ${(n.ms / o.ms).toFixed(1)} times the ${Math.round(o.ms)} ms of the previous version`,
          detail: { nodeId: n.node_id, avgMs: n.ms, previousAvgMs: o.ms, liveBundleId: live, previousBundleId: prev },
        })
      }
    }
    return out
  }

  private async reviewWaiting(tenantId: string, workflow: string | null, p: Record<string, number>): Promise<Breach[]> {
    const cutoff = new Date(this.clock.now().getTime() - p.hours * 3600_000)
    const rows = await this.root.forTenant(tenantId).query(`select v.workflow, count(*)::int as n, min(v.asked_at) as oldest from reviews v where v.status = 'asked' and not exists (select 1 from runs r where r.id = v.run_id and r.mode <> 'live') and v.asked_at < $1 and ($2::text is null or v.workflow = $2) group by v.workflow`, [cutoff.toISOString(), workflow])
    return rows.map((r) => ({ type: 'review_waiting' as const, workflow: r.workflow as string, key: `${r.workflow}:reviews`, message: `${r.workflow}: ${r.n} ${Number(r.n) === 1 ? 'review has' : 'reviews have'} waited more than ${p.hours} hours (oldest since ${iso(r.oldest)})`, detail: { waiting: r.n, oldest: iso(r.oldest) } }))
  }

  private async connectionFailures(tenantId: string, workflow: string | null, p: Record<string, number>): Promise<Breach[]> {
    const since = new Date(this.clock.now().getTime() - p.windowMinutes * 60_000)
    const rows = await this.root.forTenant(tenantId).query(
      `select r.workflow, e.data->>'name' as name, count(*)::int as n, max(e.data->>'error') as last_error
       from events e join runs r on r.id = e.run_id
       where e.type in ('call.connection','call.http') and e.data->>'error' is not null and e.ts >= $1 and r.mode = 'live' and ($2::text is null or r.workflow = $2)
       group by r.workflow, e.data->>'name' having count(*) >= $3`, [since.toISOString(), workflow, p.count])
    return rows.map((r) => ({ type: 'connection_failures' as const, workflow: r.workflow as string, key: `${r.workflow}:${r.name}`, message: `${r.workflow}: connection "${r.name}" failed ${r.n} times in the last ${p.windowMinutes} minutes (last error: ${String(r.last_error).slice(0, 120)})`, detail: { connection: r.name, failures: r.n, lastError: r.last_error } }))
  }

  private async budgetBreaches(tenantId: string): Promise<Breach[]> {
    if (!this.deps.costs) return []
    return (await this.deps.costs.budgetStatus(tenantId)).filter((b) => b.state !== 'ok').map((b) => ({
      type: 'budget' as const, workflow: b.scope === 'workflow' ? b.scopeRef : null, key: `${b.id}:${b.state}:${b.period}`, message: b.message!, detail: { budgetId: b.id, state: b.state, spentUsd: b.spentUsd, maxCostUsd: b.maxCostUsd },
    }))
  }

  /** What is wrong right now, without sending anything or storing anything. */
  async check(tenantId: string, rule: { workflow: string; type: AlertType; params: Record<string, number> }): Promise<Breach[]> {
    const p = { ...DEFAULTS[rule.type], ...rule.params }
    const wfs = rule.workflow === '*' ? await this.workflows(tenantId) : [rule.workflow]
    switch (rule.type) {
      case 'success_drop': return (await Promise.all(wfs.map((w) => this.successDrop(tenantId, w, p)))).flat()
      case 'time_doubling': return (await Promise.all(wfs.map((w) => this.timeDoubling(tenantId, w, p)))).flat()
      case 'review_waiting': return this.reviewWaiting(tenantId, rule.workflow === '*' ? null : rule.workflow, p)
      case 'connection_failures': return this.connectionFailures(tenantId, rule.workflow === '*' ? null : rule.workflow, p)
      case 'budget': return (await this.budgetBreaches(tenantId)).filter((b) => rule.workflow === '*' || b.workflow === null || b.workflow === rule.workflow)
    }
  }

  private async workflows(tenantId: string): Promise<string[]> {
    return (await this.root.forTenant(tenantId).query('select distinct workflow from bundle_labels order by workflow')).map((r) => r.workflow as string)
  }

  /** Check every enabled rule, store and send what fired. Returns the alerts created in this call. */
  async evaluate(tenantId: string): Promise<{ id: string; ruleId: string; type: AlertType; workflow: string | null; message: string; delivery: { channel: string; ok: boolean; error?: string }[]; rolledBackTo?: string }[]> {
    const db = this.root.forTenant(tenantId)
    const rules = await db.query('select * from alert_rules where enabled order by created_at')
    const now = this.clock.now()
    const fired = []
    for (const rule of rules) {
      const breaches = await this.check(tenantId, { workflow: rule.workflow, type: rule.type, params: rule.params })
      for (const b of breaches) {
        const since = new Date(now.getTime() - rule.cooldown_minutes * 60_000)
        const recent = await db.query('select 1 from alerts where rule_id = $1 and alert_key = $2 and fired_at >= $3 limit 1', [rule.id, b.key, since.toISOString()])
        if (recent.length) continue
        let rolledBackTo: string | undefined
        let rollbackNote = ''
        if (rule.auto_rollback && b.badBundleId) {
          try {
            const live = (await db.query(`select bundle_id from bundle_labels where workflow = $1 and label = 'live'`, [b.workflow]))[0]?.bundle_id
            if (live === b.badBundleId) {
              rolledBackTo = await this.deps.deployments.rollback(tenantId, b.workflow!, 'live', `alert:${rule.id}`)
              rollbackNote = ` The live label was rolled back to ${rolledBackTo}.`
            }
          } catch (e) {
            rollbackNote = ` Automatic rollback failed: ${(e as Error).message}.`
          }
        }
        const text = b.message + rollbackNote
        const delivery = await this.deliver(tenantId, rule.channels as StoredChannel[], { type: b.type, workflow: b.workflow, text })
        const id = newId('al')
        await db.query(
          'insert into alerts (tenant_id, id, rule_id, type, workflow, alert_key, message, detail, delivery, rolled_back_to, fired_at) values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)',
          [tenantId, id, rule.id, b.type, b.workflow, b.key, text, JSON.stringify(b.detail), JSON.stringify(delivery), rolledBackTo ?? null, now.toISOString()],
        )
        fired.push({ id, ruleId: rule.id as string, type: b.type, workflow: b.workflow, message: text, delivery, rolledBackTo })
      }
    }
    return fired
  }

  private async deliver(tenantId: string, channels: StoredChannel[], a: { type: string; workflow: string | null; text: string }) {
    const out: { channel: string; ok: boolean; error?: string }[] = []
    for (const c of channels) {
      try {
        if (c.kind === 'console') {
          out.push({ channel: 'console', ok: true })
        } else if (c.kind === 'email') {
          if (!this.deps.mailer) throw new QualityError(400, 'no mail sender is set up')
          await this.deps.mailer.send({ to: c.to, subject: `[Code Hands AI alert] ${a.type}${a.workflow ? ` on ${a.workflow}` : ''}`, body: a.text })
          out.push({ channel: `email:${c.to.join(',')}`, ok: true })
        } else {
          if (!this.deps.http) throw new QualityError(400, 'no http client is set up')
          const url = 'ref' in c ? await this.deps.vault?.get(c.ref) : c.url ?? (await this.deps.slackWebhook?.(tenantId))
          if (!url) throw new QualityError(400, 'no Slack webhook is saved for this workspace')
          const r = await this.deps.http.request({ method: 'POST', url, body: { text: `*Code Hands AI alert* ${a.type}: ${a.text}` } }).catch((e) => {
            throw new QualityError(400, String((e as Error).message).split(url).join('the webhook'))
          })
          if (r.status >= 300) throw new QualityError(400, `slack answered ${r.status}`)
          out.push({ channel: 'slack', ok: true })
        }
      } catch (e) {
        out.push({ channel: c.kind, ok: false, error: String((e as Error).message) })
      }
    }
    return out
  }
}
