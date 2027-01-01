import { useState } from 'react'
import { DEL, PUT, useGet } from '../api'
import { budgetBody, dailyLimit, type LimitRow } from '../budget'
import { Button, DataTable, Dialog, Field, IconButton, Input, LinkButton, PageHeader, Select } from '../ui'
import { Async, BarChart, Confirm, EmptyState, ErrorState, HBars, Meter, ScrollTable, Section, Skeleton, StatusPill, num, plural, usd, useAct, useQuery, useStepNames } from '../operate-ui'
import { ClientReport } from '../ClientReport'
import { useWorkflowNames } from '../workflow-names'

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

const dayWords = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' })
const whose = (x: Budget, nameOf: (workflow: string) => string) => (x.scope === 'tenant' ? 'The whole workspace' : x.scope === 'workflow' ? nameOf(x.scopeRef!) : x.scopeRef)

const RANGES: [string, string, number][] = [['7', 'Last 7 days', 7], ['30', 'Last 30 days', 30], ['90', 'Last 90 days', 90]]

export function Cost({ canEdit, report }: { canEdit: boolean; /** The workspace, where the client report can be made. */ report?: string }) {
  const { nameOf } = useWorkflowNames()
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
  const base = useGet<Dash>(`/v1/cost/dashboard?from=${encodeURIComponent(from)}`)
  const filtered = !!(wf || customer)
  const steps = useStepNames((d.data?.perBox ?? []).map((x) => x.workflow))
  const t = d.data?.total
  const says = !t ? undefined : t.runs ? `${usd(t.costUsd)} for ${plural(t.runs, 'run')} in the last ${range} days, ${usd(t.perRunUsd)} each.` : `Nothing spent in the last ${range} days.`
  const top = d.data?.perDay.reduce((a, x) => (x.costUsd > a.costUsd ? x : a), d.data.perDay[0])
  const paid = (d.data?.perBox ?? []).filter((x) => x.costUsd > 0)
  const tripped = (b.data ?? []).filter((x) => x.state !== 'ok')

  const limits = <Limits budgets={b} canEdit={canEdit} workflows={base.data?.perWorkflow.map((w) => w.workflow) ?? []} customers={(base.data?.perClient ?? []).map((c) => c.client).filter((c) => c !== '(none)')} />
  return (
    <>
      <PageHeader title="Cost" description={says ?? null} actions={report && <ClientReport workspace={report} />} />
      {tripped.length > 0 && (
        <div className={`notice ${tripped.some((x) => x.state === 'exceeded') ? 'bad' : 'warn'}`} role={tripped.some((x) => x.state === 'exceeded') ? 'alert' : 'status'}>
          <p><b>{tripped.some((x) => x.state === 'exceeded') ? 'A budget is used up.' : 'A budget is close to its limit.'}</b> {tripped.map((x) => `${whose(x, nameOf)} has spent ${usd(x.spentUsd)} of ${usd(x.maxCostUsd)} ${x.period === 'day' ? 'today' : 'this month'}.`).join(' ')}</p>
        </div>
      )}

      <div className="op-filters narrow" role="search" aria-label="Filters">
        <Select aria-label="Period" value={range} onChange={(e) => Q.set({ days: e.target.value })}>{RANGES.map((r) => <option key={r[0]} value={r[0]}>{r[1]}</option>)}</Select>
        <Select aria-label="Workflow" value={wf} onChange={(e) => Q.set({ workflow: e.target.value })}><option value="">All workflows</option>{(base.data?.perWorkflow ?? []).map((w) => <option key={w.workflow} value={w.workflow}>{nameOf(w.workflow)}</option>)}</Select>
        <Select aria-label="Customer" value={customer} onChange={(e) => Q.set({ customer: e.target.value })}><option value="">All customers</option>{(base.data?.perClient ?? []).filter((c) => c.client !== '(none)').map((c) => <option key={c.client}>{c.client}</option>)}</Select>
        {filtered && <Button variant="quiet" onClick={() => Q.set({ workflow: '', customer: '' })}>Clear filters</Button>}
      </div>

      {d.error && !d.data ? <ErrorState what="the costs" error={d.error} retry={d.reload} /> : !d.data ? <Skeleton rows={7} label="Loading the costs" /> : d.data.total.runs === 0 ? (
        <EmptyState title="No live runs in this period" action={<LinkButton href="#/runs">See the runs</LinkButton>}>{filtered ? 'Nothing matches these filters. Try a longer period or clear them.' : 'Costs appear as soon as a workflow runs. Only steps that call a paid model cost anything.'}</EmptyState>
      ) : (
        <>
          <Section id="perday" title="Per day" hint={top && `Most on ${dayWords(top.day)}: ${usd(top.costUsd)}. Tests and reruns are left out.`}>
            <BarChart title="Cost per day" yLabel="Dollars spent per day" data={d.data.perDay.map((x) => ({ label: x.day, value: x.costUsd, note: plural(x.runs, 'run') }))} format={usd} />
          </Section>
          <div className="op-two">
            <Section id="byflow" title="By workflow">
              <HBars label="Cost by workflow" rows={d.data.perWorkflow.map((x) => ({ key: x.workflow, label: nameOf(x.workflow), sub: plural(x.runs, 'run'), value: x.costUsd }))} format={usd} />
            </Section>
            <Section id="byclient" title="By customer">
              <HBars label="Cost by customer" rows={d.data.perClient.map((x) => ({ key: x.client, label: x.client === '(none)' ? 'No customer' : x.client, sub: plural(x.runs, 'run'), value: x.costUsd }))} format={usd} />
            </Section>
          </div>
          {limits}
          <Section flush id="bybox" title="By step" hint="A step that calls no paid model costs nothing and is not listed.">
            {paid.length === 0 ? <p className="muted">No step has cost anything.</p> : (
              <ScrollTable label="Cost by step"><table className="op-table"><thead><tr><th>Step</th><th>Workflow</th><th className="r">Times run</th><th className="r">Tokens</th><th className="r">Cost</th></tr></thead><tbody>{paid.slice(0, 12).map((x) => <tr key={x.workflow + x.nodeId}><td><b>{steps(x.workflow, x.nodeId)}</b></td><td>{nameOf(x.workflow)}</td><td className="r op-num">{num(x.visits)}</td><td className="r op-num">{num(x.tokens)}</td><td className="r op-num">{usd(x.costUsd)}</td></tr>)}</tbody></table></ScrollTable>
            )}
          </Section>
          <Section flush id="bymodel" title="By model">
            {d.data.perModel.length === 0 ? <p className="muted">No model was called.</p> : (
              <ScrollTable label="Cost by model"><table className="op-table"><thead><tr><th>Model</th><th className="r">Calls</th><th className="r">Tokens read</th><th className="r" title="The part of the tokens read that came from the provider's prompt cache, at a lower price">From cache</th><th className="r">Tokens written</th><th className="r">Cost</th></tr></thead><tbody>{d.data.perModel.map((x) => <tr key={x.model}><td><b>{x.model}</b></td><td className="r op-num">{num(x.calls)}</td><td className="r op-num">{num(x.tokensIn)}</td><td className="r op-num">{num(x.cachedTokens)}</td><td className="r op-num">{num(x.tokensOut)}</td><td className="r op-num">{usd(x.costUsd)}</td></tr>)}</tbody></table></ScrollTable>
            )}
          </Section>
          <Section flush id="top" title="The runs that cost most">
            <DataTable caption="The runs that cost most" rows={d.data.topRuns} rowKey={(r) => r.runId} columns={[
              { key: 'wf', header: 'Run', primary: true, cell: (r) => <a href={`#/runs/${r.runId}`}>{nameOf(r.workflow)}</a> },
              { key: 'who', header: 'Customer', cell: (r) => r.customer ?? <span className="muted">None</span> },
              { key: 'st', header: 'Status', cell: (r) => <StatusPill status={r.status} /> },
              { key: 'c', header: 'Cost', align: 'right', cell: (r) => <span className="op-num">{usd(r.costUsd)}</span> },
            ]} />
          </Section>
        </>
      )}
      {(d.data ? d.data.total.runs === 0 : d.error) && limits}
    </>
  )
}

/** What stops runs and what only warns, in one list: the difference is the first thing each line says. */
function Limits({ budgets, canEdit, workflows, customers }: { budgets: ReturnType<typeof useGet<Budget[]>>; canEdit: boolean; workflows: string[]; customers: string[] }) {
  const { nameOf } = useWorkflowNames()
  const day = useGet<{ limits: LimitRow[]; usageToday: { costUsd: number } }>('/v1/budgets')
  const { busy, act } = useAct(budgets.reload)
  const [form, setForm] = useState<'limit' | 'budget'>()
  const [removing, setRemoving] = useState<Budget>()
  const row = day.data && dailyLimit(day.data.limits)
  const max = row?.max_cost_usd == null ? undefined : Number(row.max_cost_usd)
  const spent = day.data?.usageToday.costUsd ?? 0
  return (
    <Section id="budgets" title="Limits and budgets" hint={canEdit ? 'The daily limit stops runs. A budget only warns you.' : 'The agency owner sets these.'} actions={canEdit && <Button size="sm" onClick={() => setForm('budget')}>Add a budget</Button>}>
      <Async state={day} what="the daily limit" rows={1}>{() => (
        <Async state={budgets} what="budgets" rows={2}>{() => (
          <ul className="ql">
            <li><div className="ql-row">
              <span className="ql-what"><b>Daily limit</b><span className="small muted">{max === undefined ? 'None, so spend never stops a run.' : 'When a day (UTC) reaches this, new model calls are refused and those runs fail.'}</span></span>
              <span className="ql-num" data-bad={max !== undefined && spent >= max}><b className="op-num">{max === undefined ? `${usd(spent)} today` : `${usd(spent)} of ${usd(max)} today`}</b>{max !== undefined && <Meter value={spent} max={max} label={`${usd(spent)} of ${usd(max)} used today`} warnAt={0.8} />}</span>
              {canEdit && <Button size="sm" onClick={() => setForm('limit')}>{max === undefined ? 'Set a limit' : 'Change'}</Button>}
            </div></li>
            {budgets.data!.map((x) => (
              <li key={x.id}><div className="ql-row">
                <span className="ql-what"><b>{x.scope === 'tenant' ? 'Whole workspace' : x.scope === 'workflow' ? nameOf(x.scopeRef!) : x.scopeRef}</b><span className="small muted">Budget per {x.period}{x.scope === 'client' ? ' for this customer' : x.scope === 'workflow' ? ' for this workflow' : ''}. Warns at {x.warnPercent}%.</span></span>
                <span className="ql-num" data-warn={x.state === 'warning'} data-bad={x.state === 'exceeded'}><b className="op-num">{usd(x.spentUsd)} of {usd(x.maxCostUsd)}{x.state === 'exceeded' ? ', over' : ''}</b><Meter value={x.spentUsd} max={x.maxCostUsd} label={`${usd(x.spentUsd)} of ${usd(x.maxCostUsd)} used`} warnAt={x.warnPercent / 100} /></span>
                {canEdit && <IconButton icon="trash" size="sm" label={`Remove the budget of ${x.scope === 'tenant' ? 'the whole workspace' : x.scopeRef} per ${x.period}`} onClick={() => setRemoving(x)} />}
              </div></li>
            ))}
          </ul>
        )}</Async>
      )}</Async>
      {form === 'limit' && <DailyLimitForm row={row} spent={spent} onClose={() => setForm(undefined)} saved={() => { setForm(undefined); day.reload() }} />}
      {form === 'budget' && <BudgetForm workflows={workflows} customers={customers} onClose={() => setForm(undefined)} saved={() => { setForm(undefined); budgets.reload() }} />}
      {removing && <Confirm title="Remove this budget?" confirm="Remove the budget" danger busy={busy === removing.id} onCancel={() => setRemoving(undefined)} onConfirm={async () => { if (await act(removing.id, () => DEL(`/v1/cost/budgets/${removing.id}`), 'Budget removed.')) setRemoving(undefined) }}><p>You are no longer warned about {usd(removing.maxCostUsd)} per {removing.period}. Your runs are not touched.</p></Confirm>}
    </Section>
  )
}

function DailyLimitForm({ row, spent, onClose, saved }: { row: LimitRow | undefined; spent: number; onClose: () => void; saved: () => void }) {
  const now = row?.max_cost_usd == null ? '' : String(Number(row.max_cost_usd))
  const [amount, setAmount] = useState(now)
  const { busy, act } = useAct(saved)
  const body = budgetBody(row, amount)
  const low = Number(amount) > 0 && Number(amount) <= spent
  return (
    <Dialog as="form" size="sm" title="Daily limit" description="When a day (UTC) reaches it, new model calls are refused and those runs fail. Raise the limit, then run them again." onClose={onClose} busy={!!busy}
      onSubmit={() => { if (body && amount !== now) void act('limit', () => PUT('/v1/budgets/tenant-day', body), amount.trim() ? 'Daily limit saved.' : 'Daily limit removed.') }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={!body || amount === now}>Save the limit</Button></>}>
      <Field label="Dollars a day" help="Leave it empty for no limit." error={body ? undefined : 'Type an amount above zero.'}><Input type="number" min={0.01} step="0.5" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
      {low && <p className="small cx-warn">{usd(spent)} is spent already today, so runs would stop at once.</p>}
    </Dialog>
  )
}

function BudgetForm({ workflows, customers, onClose, saved }: { workflows: string[]; customers: string[]; onClose: () => void; saved: () => void }) {
  const { nameOf } = useWorkflowNames()
  const { busy, act } = useAct(saved)
  const [f, setF] = useState({ scope: 'tenant', ref: '', period: 'day', max: '5', warn: '80' })
  const needsRef = f.scope !== 'tenant'
  const badMax = !(Number(f.max) > 0)
  const badWarn = !(Number(f.warn) >= 1 && Number(f.warn) <= 100)
  const bad = badMax || badWarn || (needsRef && !f.ref)
  return (
    <Dialog as="form" title="Add a budget" description="You are warned here and in Alerts. A budget never stops a run." onClose={onClose} busy={!!busy}
      onSubmit={() => { if (!bad) void act('new', () => PUT('/v1/cost/budgets', { scope: f.scope, ...(needsRef ? { scopeRef: f.ref } : {}), period: f.period, maxCostUsd: Number(f.max), warnPercent: Math.round(Number(f.warn)) }), 'Budget saved.') }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={bad}>Add the budget</Button></>}>
      <div className="form-grid">
        <Field label="For"><Select value={f.scope} onChange={(e) => setF({ ...f, scope: e.target.value, ref: '' })}><option value="tenant">The whole workspace</option><option value="workflow">One workflow</option><option value="client">One customer</option></Select></Field>
        {needsRef && <Field label={f.scope === 'workflow' ? 'Workflow' : 'Customer'}><Select value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })}><option value="">Pick one</option>{(f.scope === 'workflow' ? workflows : customers).map((x) => <option key={x} value={x}>{f.scope === 'workflow' ? nameOf(x) : x}</option>)}</Select></Field>}
        <Field label="Dollars" error={badMax ? 'Above zero.' : undefined}><Input type="number" min={0.01} step="0.5" value={f.max} onChange={(e) => setF({ ...f, max: e.target.value })} /></Field>
        <Field label="Per"><Select value={f.period} onChange={(e) => setF({ ...f, period: e.target.value })}><option value="day">Day</option><option value="month">Month</option></Select></Field>
        <Field label="Warn at percent" error={badWarn ? 'From 1 to 100.' : undefined}><Input type="number" min={1} max={100} value={f.warn} onChange={(e) => setF({ ...f, warn: e.target.value })} /></Field>
      </div>
    </Dialog>
  )
}
