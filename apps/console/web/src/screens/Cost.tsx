import { useEffect, useState } from 'react'
import { DEL, PUT, useGet } from '../api'
import { budgetBody, dailyLimit, type LimitRow } from '../budget'
import { PageHead, Spinner } from '../ui'
import { Async, BarChart, Confirm, EmptyState, ErrorState, HBars, Meter, ScrollTable, Section, Skeleton, Stat, Tag, num, plural, usd, useAct, useQuery } from '../operate-ui'

interface Dash {
  from: string; to: string; total: { runs: number; costUsd: number; tokens: number; perRunUsd: number }
  perDay: { day: string; runs: number; costUsd: number }[]
  perBox: { workflow: string; nodeId: string; visits: number; costUsd: number; tokens: number }[]
  perModel: { model: string; calls: number; costUsd: number; tokensIn: number; tokensOut: number; cachedTokens: number }[]
  perClient: { client: string; runs: number; costUsd: number }[]
  perWorkflow: { workflow: string; runs: number; costUsd: number }[]
  topRuns: { runId: string; workflow: string; customer: string | null; status: string; costUsd: number }[]
}
interface Budget { id: string; scope: 'tenant' | 'workflow' | 'client'; scopeRef: string | null; period: 'day' | 'month'; maxCostUsd: number; warnPercent: number; spentUsd: number; usedPercent: number; state: 'ok' | 'warning' | 'exceeded'; message: string | null }

const RANGES: [string, string, number][] = [['7', 'Last 7 days', 7], ['30', 'Last 30 days', 30], ['90', 'Last 90 days', 90]]

export function Cost({ canEdit }: { canEdit: boolean }) {
  const Q = useQuery()
  const range = Q.get('days') || '30'
  const wf = Q.get('workflow')
  const customer = Q.get('customer')
  const from = new Date(Math.floor((Date.now() - Number(range) * 86400e3) / 3600e3) * 3600e3).toISOString()
  const u = new URLSearchParams({ from })
  if (wf) u.set('workflow', wf)
  if (customer) u.set('customer', customer)
  const d = useGet<Dash>(`/v1/cost/dashboard?${u}`)
  const b = useGet<Budget[]>('/v1/cost/budgets')
  const [all, setAll] = useState<Dash>()
  const base = useGet<Dash>(`/v1/cost/dashboard?from=${encodeURIComponent(from)}`)
  void all; void setAll
  const filtered = !!(wf || customer)
  const tripped = (b.data ?? []).filter((x) => x.state !== 'ok')

  return (
    <>
      <PageHead title="Cost" sub={"What your runs cost and where the money goes. Replays and reruns are left out. Set a budget to be warned early."}>
        <select aria-label="Period" value={range} onChange={(e) => Q.set({ days: e.target.value })} style={{ width: 'auto' }}>{RANGES.map((r) => <option key={r[0]} value={r[0]}>{r[1]}</option>)}</select>
      </PageHead>
      {tripped.length > 0 && (
        <div className={`notice ${tripped.some((x) => x.state === 'exceeded') ? 'bad' : 'warn'}`} role={tripped.some((x) => x.state === 'exceeded') ? 'alert' : 'status'}>
          <b>{tripped.some((x) => x.state === 'exceeded') ? 'A budget is used up.' : 'A budget is close to its limit.'}</b> {tripped.map((x) => x.message).filter(Boolean).join(' ')}
        </div>
      )}

      <section className="card op-toolbar" aria-label="Filters">
        <label className="field">Workflow<select value={wf} onChange={(e) => Q.set({ workflow: e.target.value })}><option value="">All workflows</option>{(base.data?.perWorkflow ?? []).map((w) => <option key={w.workflow}>{w.workflow}</option>)}</select></label>
        <label className="field">Customer<select value={customer} onChange={(e) => Q.set({ customer: e.target.value })}><option value="">All customers</option>{(base.data?.perClient ?? []).filter((c) => c.client !== '(none)').map((c) => <option key={c.client}>{c.client}</option>)}</select></label>
        {filtered && <button className="sm" onClick={() => Q.set({ workflow: '', customer: '' })}>Clear filters</button>}
      </section>

      {d.error && !d.data ? <section className="card"><ErrorState what="the costs" error={d.error} retry={d.reload} /></section> : !d.data ? <section className="card"><Skeleton rows={7} label="Loading the costs" /></section> : d.data.total.runs === 0 ? (
        <section className="card"><EmptyState title="No live runs in this period" action={<a href="#/runs"><button>See the runs</button></a>}>{filtered ? 'Nothing matches these filters. Try a longer period or clear them.' : 'Costs appear as soon as a workflow runs. A box that calls no model costs nothing, so a workflow made of plain code can show zero.'}</EmptyState></section>
      ) : (
        <>
          <div className="op-stats">
            <Stat label="Spent" value={usd(d.data.total.costUsd)} sub={`in the last ${range} days`} />
            <Stat label="Runs" value={num(d.data.total.runs)} sub={`${usd(d.data.total.perRunUsd)} each on average`} />
            <Stat label="Tokens" value={num(d.data.total.tokens)} sub="Words read and written by models" />
            <Stat label="Most expensive day" value={usd(Math.max(...d.data.perDay.map((x) => x.costUsd), 0))} sub={d.data.perDay.length ? d.data.perDay.reduce((a, x) => (x.costUsd > a.costUsd ? x : a)).day : undefined} />
          </div>
          <Section id="perday" title="Spend per day" hint="Each bar is one day (UTC). Days with no runs have no bar.">
            <BarChart title="Cost per day" yLabel="Dollars spent per day" data={d.data.perDay.map((x) => ({ label: x.day, value: x.costUsd, note: plural(x.runs, 'run') }))} format={usd} />
          </Section>
          <div className="op-two">
            <Section id="byflow" title="By workflow" hint="Where the money goes first.">
              {d.data.perWorkflow.length === 0 ? <p className="muted small">Nothing yet.</p> : <HBars label="Cost by workflow" rows={d.data.perWorkflow.map((x) => ({ key: x.workflow, label: x.workflow, sub: plural(x.runs, 'run'), value: x.costUsd }))} format={usd} />}
            </Section>
            <Section id="byclient" title="By customer" hint="Useful when you bill or budget per customer.">
              {d.data.perClient.length === 0 ? <p className="muted small">Nothing yet.</p> : <HBars label="Cost by customer" rows={d.data.perClient.map((x) => ({ key: x.client, label: x.client === '(none)' ? 'No customer' : x.client, sub: plural(x.runs, 'run'), value: x.costUsd }))} format={usd} />}
            </Section>
          </div>
          <div className="op-two">
            <Section flush id="bybox" title="By box" hint="The boxes that cost the most. A box that calls no model costs nothing.">
              {d.data.perBox.filter((x) => x.costUsd > 0).length === 0 ? <EmptyState title="No box has cost anything">Only boxes that call a paid model add cost.</EmptyState> : (
                <ScrollTable label="Cost by box"><table className="op-table"><thead><tr><th>Workflow</th><th>Box</th><th className="r">Visits</th><th className="r">Tokens</th><th className="r">Cost</th></tr></thead><tbody>{d.data.perBox.filter((x) => x.costUsd > 0).slice(0, 12).map((x) => <tr key={x.workflow + x.nodeId}><td>{x.workflow}</td><td><b>{x.nodeId}</b></td><td className="r op-num">{num(x.visits)}</td><td className="r op-num">{num(x.tokens)}</td><td className="r op-num">{usd(x.costUsd)}</td></tr>)}</tbody></table></ScrollTable>
              )}
            </Section>
            <Section flush id="bymodel" title="By model" hint="Which models you pay for. Changing a box to a cheaper model is a Rerun from this box away.">
              {d.data.perModel.length === 0 ? <EmptyState title="No model was called" /> : (
                <ScrollTable label="Cost by model"><table className="op-table"><thead><tr><th>Model</th><th className="r">Calls</th><th className="r">Tokens in</th><th className="r" title="Part of tokens in that the provider read from its prompt cache, at a lower price">From cache</th><th className="r">Tokens out</th><th className="r">Cost</th></tr></thead><tbody>{d.data.perModel.map((x) => <tr key={x.model}><td><b>{x.model}</b></td><td className="r op-num">{num(x.calls)}</td><td className="r op-num">{num(x.tokensIn)}</td><td className="r op-num">{num(x.cachedTokens)}</td><td className="r op-num">{num(x.tokensOut)}</td><td className="r op-num">{usd(x.costUsd)}</td></tr>)}</tbody></table></ScrollTable>
              )}
            </Section>
          </div>
          <Section flush id="top" title="Most expensive runs">
            {d.data.topRuns.length === 0 ? <EmptyState title="No runs yet" /> : <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>{d.data.topRuns.map((r) => <li key={r.runId}><a className="op-rowcard" href={`#/runs/${r.runId}`}><span className="top"><span><b>{r.workflow}</b> <span className="small muted">{r.customer ?? 'No customer'} · {r.status}</span></span><b className="op-num">{usd(r.costUsd)}</b></span></a></li>)}</ul>}
          </Section>
        </>
      )}
      <DailyLimit canEdit={canEdit} />
      <Budgets state={b} canEdit={canEdit} workflows={base.data?.perWorkflow.map((w) => w.workflow) ?? []} customers={(base.data?.perClient ?? []).map((c) => c.client).filter((c) => c !== '(none)')} />
    </>
  )
}

/** The one limit on this screen that stops runs. */
function DailyLimit({ canEdit }: { canEdit: boolean }) {
  const state = useGet<{ limits: LimitRow[]; usageToday: { costUsd: number } }>('/v1/budgets')
  return (
    <Section id="daily-limit" title="Stop runs at a daily limit" hint="When today's spend (UTC day) reaches this, new model calls are refused and those runs fail. Raise the limit, then rerun them.">
      <Async state={state} what="the daily limit" rows={2}>{() => <DailyLimitForm row={dailyLimit(state.data!.limits)} spent={state.data!.usageToday.costUsd} canEdit={canEdit} saved={state.reload} />}</Async>
    </Section>
  )
}

function DailyLimitForm({ row, spent, canEdit, saved }: { row: LimitRow | undefined; spent: number; canEdit: boolean; saved: () => void }) {
  const now = row?.max_cost_usd == null ? '' : String(Number(row.max_cost_usd))
  const [amount, setAmount] = useState(now)
  const { busy, act } = useAct(saved)
  useEffect(() => setAmount(now), [now])
  const body = budgetBody(row, amount)
  return (
    <>
      <p>{now ? <>Runs stop at <b>{usd(Number(now))}</b> a day.</> : 'No daily limit is set, so spend never stops a run.'} <span className="muted">Spent today: {usd(spent)}.</span></p>
      {canEdit ? (
        <div className="op-inline-form">
          <label className="field" style={{ maxWidth: 220 }}>Dollars a day, empty for none<input type="number" min={0.01} step="0.5" value={amount} onChange={(e) => setAmount(e.target.value)} /></label>
          <button className="pri" disabled={!body || amount === now || busy === 'limit'} onClick={() => act('limit', () => PUT('/v1/budgets/tenant-day', body), amount.trim() ? 'Daily limit saved.' : 'Daily limit removed.')}>{busy === 'limit' ? <Spinner /> : 'Save the limit'}</button>
          {!body && <span className="small muted">Type an amount above zero.</span>}
        </div>
      ) : <p className="small muted">The agency owner sets this.</p>}
    </>
  )
}

function Budgets({ state, canEdit, workflows, customers }: { state: ReturnType<typeof useGet<Budget[]>>; canEdit: boolean; workflows: string[]; customers: string[] }) {
  const { busy, act } = useAct(state.reload)
  const [f, setF] = useState({ scope: 'tenant', ref: '', period: 'day', max: '5', warn: '80' })
  const [removing, setRemoving] = useState<Budget>()
  const needsRef = f.scope !== 'tenant'
  const bad = !(Number(f.max) > 0) || !(Number(f.warn) >= 1 && Number(f.warn) <= 100) || (needsRef && !f.ref)
  return (
    <Section flush id="budgets" title="Budgets" hint="A budget warns you when spend this day or month reaches the warning percent. A budget below only warns.">
      <Async state={state} what="budgets" rows={3}>{() => state.data!.length === 0 ? <EmptyState title="No budgets yet">{canEdit ? 'Start with a daily limit for the whole workspace. You get a warning at 80 percent, here and in Alerts.' : 'The agency owner sets budgets.'}</EmptyState> : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {state.data!.map((x) => (
            <li key={x.id}><div className="op-rowcard">
              <span className="top"><b>{x.scope === 'tenant' ? 'The whole workspace' : x.scope === 'workflow' ? `Workflow ${x.scopeRef}` : `Customer ${x.scopeRef}`}, per {x.period}</b><Tag tone={x.state === 'ok' ? 'g' : x.state === 'warning' ? 'w' : 'b'}>{x.state === 'ok' ? 'Within budget' : x.state === 'warning' ? 'Close to the limit' : 'Over the limit'}</Tag></span>
              <span className="row"><Meter value={x.spentUsd} max={x.maxCostUsd} label={`${usd(x.spentUsd)} of ${usd(x.maxCostUsd)} used`} warnAt={x.warnPercent / 100} /><span className="small op-num">{usd(x.spentUsd)} of {usd(x.maxCostUsd)} ({Math.round(x.usedPercent)}%)</span></span>
              <span className="meta"><span>Warns at {x.warnPercent}%</span>{canEdit && <button className="sm op-danger" onClick={() => setRemoving(x)}>Remove</button>}</span>
            </div></li>
          ))}
        </ul>
      )}</Async>
      {canEdit && (
        <div className="op-inline-form" style={{ padding: '0 var(--s4) var(--s4)' }}>
          <label className="field" style={{ maxWidth: 200 }}>Applies to<select value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value, ref: '' })}><option value="tenant">The whole workspace</option><option value="workflow">One workflow</option><option value="client">One customer</option></select></label>
          {needsRef && <label className="field" style={{ maxWidth: 200 }}>{f.scope === 'workflow' ? 'Workflow' : 'Customer'}<select value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })}><option value="">Pick one</option>{(f.scope === 'workflow' ? workflows : customers).map((x) => <option key={x}>{x}</option>)}</select></label>}
          <label className="field" style={{ maxWidth: 140 }}>Limit in dollars<input type="number" min={0.01} step="0.5" value={f.max} onChange={(e) => setF({ ...f, max: e.target.value })} /></label>
          <label className="field" style={{ maxWidth: 130 }}>Per<select value={f.period} onChange={(e) => setF({ ...f, period: e.target.value })}><option value="day">day</option><option value="month">month</option></select></label>
          <label className="field" style={{ maxWidth: 140 }}>Warn at percent<input type="number" min={1} max={100} value={f.warn} onChange={(e) => setF({ ...f, warn: e.target.value })} /></label>
          <button className="pri" disabled={bad || busy === 'new'} onClick={() => act('new', () => PUT('/v1/cost/budgets', { scope: f.scope, ...(needsRef ? { scopeRef: f.ref } : {}), period: f.period, maxCostUsd: Number(f.max), warnPercent: Math.round(Number(f.warn)) }), 'Budget saved.')}>{busy === 'new' ? <Spinner /> : 'Save the budget'}</button>
          {bad && <span className="small muted">{needsRef && !f.ref ? 'Pick which one.' : 'Type a limit above zero and a warning between 1 and 100.'}</span>}
        </div>
      )}
      {removing && <Confirm title="Remove this budget?" confirm="Remove the budget" danger busy={busy === removing.id} onCancel={() => setRemoving(undefined)} onConfirm={async () => { if (await act(removing.id, () => DEL(`/v1/cost/budgets/${removing.id}`), 'Budget removed.')) setRemoving(undefined) }}><p>Spend is no longer compared with {usd(removing.maxCostUsd)} per {removing.period}. Nothing is deleted from your runs.</p></Confirm>}
    </Section>
  )
}
