import { useState } from 'react'
import { DEL, POST, PUT, useGet } from '../api'
import { emailOk } from '../email'
import { DataTable, PageHead, Spinner, toast, type Column } from '../ui'
import { Async, Confirm, EmptyState, Section, Segmented, Stat, Tag, WorkflowSelect, ago, exact, plural, useAct } from '../operate-ui'
import { ReviewNotices, type NoticeView } from './ReviewNotices'

interface Rule { id: string; type: string; workflow: string | null; params: Record<string, number>; channels: { kind: string; to?: string[] }[]; autoRollback: boolean; enabled: boolean; cooldownMinutes: number }
interface Fired { id: string; type: string; workflow: string | null; message: string; firedAt: string; acknowledged: boolean; rolledBackTo?: string | null; delivery?: { channel: string; ok: boolean; error?: string }[] }

const TYPES: Record<string, { name: string; says: string; params: [string, string, number][] }> = {
  success_drop: { name: 'Success rate drops', says: 'Fires when the live version succeeds noticeably less often than the one before it.', params: [['dropPoints', 'Drop in points (percent)', 5], ['minRuns', 'Runs needed on each version', 5]] },
  time_doubling: { name: 'Runs take much longer', says: 'Fires when a box takes several times as long as it did on the previous version.', params: [['factor', 'Times as long', 2], ['minRuns', 'Runs needed on each version', 5]] },
  review_waiting: { name: 'A review waits too long', says: 'Fires when something has waited for a person longer than the limit. The Review queue uses the same limit as its target.', params: [['hours', 'Hours a review may wait', 24]] },
  connection_failures: { name: 'A connection keeps failing', says: 'Fires when one connection to another system fails several times in a short time.', params: [['count', 'Failures', 3], ['windowMinutes', 'Within minutes', 60]] },
  budget: { name: 'A budget is nearly used', says: 'Fires when a cost budget reaches its warning percent. Budgets are set on the Cost screen.', params: [] },
}

const describe = (r: Rule) => {
  const t = TYPES[r.type]
  const nums = t?.params.map(([k, label]) => `${label.toLowerCase()}: ${r.params[k] ?? '-'}`).join(', ')
  return nums || t?.says || ''
}

export function Alerts({ canEdit }: { canEdit: boolean }) {
  const rules = useGet<Rule[]>('/v1/alert-rules')
  const [show, setShow] = useState<'open' | 'all'>('open')
  const alerts = useGet<Fired[]>(`/v1/alerts?limit=100${show === 'open' ? '&open=true' : ''}`, { every: 10000 })
  const all = useGet<Fired[]>('/v1/alerts?limit=100&open=true', { every: 10000 })
  const reload = () => (rules.reload(), alerts.reload(), all.reload())
  const notices = useGet<NoticeView>(canEdit ? '/v1/review-notices' : null)
  const { busy, act } = useAct(reload)
  const [removing, setRemoving] = useState<Rule>()
  const [editing, setEditing] = useState<string>()
  const ruleCols: Column<Rule>[] = [
    { key: 'type', header: 'Watches for', primary: true, cell: (r) => <><b>{TYPES[r.type]?.name ?? r.type}</b><div className="small muted" style={{ maxWidth: 320 }}>{TYPES[r.type]?.says}</div></> },
    { key: 'wf', header: 'Workflow', cell: (r) => r.workflow && r.workflow !== '*' ? r.workflow : <span className="muted">All</span> },
    { key: 'limits', header: 'Limits', secondary: true, cell: (r) => <span className="small">{describe(r)}</span> },
    { key: 'tells', header: 'Tells', secondary: true, cell: (r) => <span className="small">{r.channels.map((c) => (c.kind === 'email' ? `email ${c.to?.join(', ')}` : c.kind === 'console' ? 'this screen' : c.kind)).join(', ')}{r.autoRollback ? <> <Tag tone="w">rolls back live</Tag></> : null}</span> },
    { key: 'on', header: 'State', cell: (r) => <Tag tone={r.enabled ? 'g' : undefined}>{r.enabled ? 'On' : 'Off'}</Tag> },
  ]
  const open = all.data?.length ?? 0
  const on = (rules.data ?? []).filter((r) => r.enabled).length
  return (
    <>
      <PageHead title="Alerts" sub={"Rules that tell you something changed before a customer does. The server checks every minute; Check now does it right away."}>
        <button className="sm" disabled={busy === 'eval'} onClick={() => act('eval', async () => { const r = await POST('/v1/alerts/evaluate'); toast(r.length ? `${plural(r.length, 'new alert')}.` : 'Checked. Nothing to report.') }, undefined)}>{busy === 'eval' ? <><Spinner /> Checking</> : 'Check now'}</button>
      </PageHead>
      <div className="op-stats">
        <Stat label="Needs a look" value={open} tone={open ? 'w' : 'g'} sub={open ? 'Not marked as seen' : 'Nothing open'} />
        <Stat label="Rules on" value={`${on} of ${rules.data?.length ?? 0}`} sub={on ? 'Watching now' : 'Nothing is being watched'} tone={on ? undefined : 'w'} />
      </div>

      <Section flush id="fired" title="What fired" actions={<Segmented label="Show" value={show} onChange={setShow} options={[{ value: 'open', label: 'Open', count: open }, { value: 'all', label: 'All' }]} />}>
        <Async state={alerts} what="alerts" rows={4}>{() => alerts.data!.length === 0 ? <EmptyState title={show === 'open' ? 'Nothing needs a look' : 'No alerts yet'}>{show === 'open' ? 'Every alert has been seen.' : 'When a rule finds something, it shows here with what it found and when.'}</EmptyState> : (
          <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
            {alerts.data!.map((a) => (
              <li key={a.id}><div className="op-rowcard">
                <span className="top"><span className="row">{a.acknowledged ? <Tag>Seen</Tag> : <Tag tone="w">New</Tag>}<b>{TYPES[a.type]?.name ?? (a.type === 'mail_intake' ? 'Mail could not be taken in' : a.type)}</b></span><span className="small muted" title={exact(a.firedAt)}>{ago(a.firedAt)}</span></span>
                <span className="op-wrap">{a.message}</span>
                {a.delivery?.filter((d) => !d.ok).map((d) => <span key={d.channel} className="small op-wrap" style={{ color: 'var(--bad)' }}>Not sent by {d.channel}: {d.error}</span>)}
                <span className="meta">{a.workflow && <><a href={`#/runs?workflow=${a.workflow}`}>See its runs</a><a href={`#/deployments/${a.workflow}`}>Deployments</a></>}{a.rolledBackTo && <Tag tone="w">Live was rolled back</Tag>}{!a.acknowledged && <button className="sm" disabled={busy === a.id} onClick={() => act(a.id, () => POST(`/v1/alerts/${a.id}/ack`), 'Marked as seen.')}>Mark as seen</button>}</span>
              </div></li>
            ))}
          </ul>
        )}</Async>
      </Section>

      <Section flush id="rules" title="Rules" hint="What is being watched. A rule that fired stays quiet for its cool-down so one problem does not send a hundred messages.">
        <Async state={rules} what="alert rules" rows={3}>{() => rules.data!.length === 0 ? <EmptyState title="No rules yet">Start with "A review waits too long" so nothing sits unanswered, and "Success rate drops" on your live workflow. Add them below.</EmptyState> : (
          <>
            <DataTable<Rule> caption="Alert rules" rows={rules.data!} rowKey={(r) => r.id} columns={ruleCols} actions={canEdit ? (r) => <RuleActions r={r} canEdit busy={busy} act={act} onRemove={setRemoving} onEdit={setEditing} /> : undefined} />
            {editing && rules.data!.find((r) => r.id === editing) && <div style={{ padding: '0 var(--s4) var(--s4)' }}><b>Limits for {TYPES[rules.data!.find((r) => r.id === editing)!.type]?.name}</b><EditParams r={rules.data!.find((r) => r.id === editing)!} onDone={() => { setEditing(undefined); reload() }} /></div>}
          </>
        )}</Async>
      </Section>

      {canEdit ? <NewRule onCreated={reload} slackReady={!!notices.data?.slack.configured} /> : <div className="notice">Only the agency owner changes alert rules.</div>}
      {canEdit && <ReviewNotices state={notices} />}
      {removing && (
        <Confirm title="Remove this alert rule?" confirm="Remove the rule" danger busy={busy === removing.id} onCancel={() => setRemoving(undefined)} onConfirm={async () => { if (await act(removing.id, () => DEL(`/v1/alert-rules/${removing.id}`), 'Rule removed.')) setRemoving(undefined) }}>
          <p>{TYPES[removing.type]?.name ?? removing.type}{removing.workflow ? ` on ${removing.workflow}` : ''} stops being watched. Alerts it already raised stay in the list.</p>
        </Confirm>
      )}
    </>
  )
}

function RuleActions({ r, canEdit, busy, act, onRemove, onEdit }: { r: Rule; canEdit: boolean; busy?: string; act: ReturnType<typeof useAct>['act']; onRemove: (r: Rule) => void; onEdit: (id: string | undefined) => void }) {
  if (!canEdit) return null
  return (
    <span className="row">
      {(TYPES[r.type]?.params.length ?? 0) > 0 && <button className="sm" onClick={() => onEdit(r.id)}>Change limits</button>}
      <button className="sm" disabled={busy === r.id} onClick={() => act(r.id, () => PUT(`/v1/alert-rules/${r.id}`, { enabled: !r.enabled }), r.enabled ? 'Turned off.' : 'Turned on.')}>{r.enabled ? 'Turn off' : 'Turn on'}</button>
      <button className="sm op-danger" onClick={() => onRemove(r)}>Remove</button>
    </span>
  )
}

function EditParams({ r, onDone }: { r: Rule; onDone: () => void }) {
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(TYPES[r.type].params.map(([k, , d]) => [k, String(r.params[k] ?? d)])))
  const { busy, act } = useAct()
  const bad = Object.values(v).some((x) => !(Number(x) > 0))
  return (
    <div className="op-inline-form" style={{ padding: 'var(--s3) 0' }}>
      {TYPES[r.type].params.map(([k, label]) => <label key={k} className="field">{label}<input type="number" min={1} step="any" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></label>)}
      <button className="pri" disabled={bad || busy === 'p'} onClick={async () => { if (await act('p', () => PUT(`/v1/alert-rules/${r.id}`, { params: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number(x)])) }), 'Limits saved.')) onDone() }}>Save the limits</button>
      <button onClick={onDone}>Cancel</button>
    </div>
  )
}

function NewRule({ onCreated, slackReady }: { onCreated: () => void; slackReady: boolean }) {
  const [type, setType] = useState('review_waiting')
  const [workflow, setWorkflow] = useState('')
  const [email, setEmail] = useState('')
  const [v, setV] = useState<Record<string, string>>({})
  const [rollback, setRollback] = useState(false)
  const [slack, setSlack] = useState(false)
  const { busy, act } = useAct(onCreated)
  const meta = TYPES[type]
  const badEmail = email.trim() !== '' && !emailOk(email)
  const params = Object.fromEntries(meta.params.map(([k, , d]) => [k, Number(v[k] || d)]))
  const canRoll = (type === 'success_drop' || type === 'time_doubling') && !!workflow
  return (
    <Section id="new-rule" title="New rule" hint={meta.says}>
      <div className="form-grid">
        <label className="field">Watch for<select value={type} onChange={(e) => { setType(e.target.value); setV({}); setRollback(false) }}>{Object.entries(TYPES).map(([k, x]) => <option key={k} value={k}>{x.name}</option>)}</select></label>
        <label className="field">Workflow<WorkflowSelect value={workflow} onChange={setWorkflow} anyLabel="All workflows" /></label>
        {meta.params.map(([k, label, d]) => <label key={k} className="field">{label}<input type="number" min={1} step="any" value={v[k] ?? String(d)} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></label>)}
        <label className="field">Also email (optional)<input type="text" inputMode="email" autoComplete="off" aria-invalid={badEmail} value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ops@example.com" />{badEmail && <span className="small" style={{ color: 'var(--bad)' }}>That does not look like an email address.</span>}</label>
      </div>
      {canRoll && <label className="row"><input type="checkbox" checked={rollback} onChange={(e) => setRollback(e.target.checked)} /> <span>Also roll live back to the previous version when this fires. Off unless you turn it on.</span></label>}
      <label className="row"><input type="checkbox" checked={slack && slackReady} disabled={!slackReady} onChange={(e) => setSlack(e.target.checked)} /> <span>Also post to Slack{slackReady ? '' : ' (save a webhook under Tell reviewers first)'}</span></label>
      <div className="row"><button className="pri" disabled={busy === 'create' || badEmail || Object.values(params).some((x) => !(x > 0))} onClick={() => act('create', () => POST('/v1/alert-rules', { type, ...(workflow ? { workflow } : {}), params, channels: [{ kind: 'console' }, ...(email.trim() ? [{ kind: 'email', to: [email.trim()] }] : []), ...(slack && slackReady ? [{ kind: 'slack' }] : [])], ...(rollback && canRoll ? { autoRollback: true } : {}) }), 'Rule created.')}>{busy === 'create' ? <Spinner /> : 'Create the rule'}</button><span className="small muted">Every rule also shows on this screen. Mail needs a mail server (see the deploy notes).</span></div>
    </Section>
  )
}
