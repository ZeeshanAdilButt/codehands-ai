import { useState } from 'react'
import { DEL, POST, PUT, useGet } from '../api'
import { emailOk } from '../email'
import { Button, Dialog, Field, IconButton, Input, Select, PageHeader, toast } from '../ui'
import { Async, Confirm, EmptyState, Section, Segmented, WorkflowSelect, ago, exact, plural, useAct } from '../operate-ui'
import { ReviewNotices, type NoticeView } from './ReviewNotices'
import { useWorkflowNames } from '../workflow-names'

interface Rule { id: string; type: string; workflow: string | null; params: Record<string, number>; channels: { kind: string; to?: string[] }[]; autoRollback: boolean; enabled: boolean; cooldownMinutes: number }
interface Fired { id: string; type: string; workflow: string | null; message: string; firedAt: string; acknowledged: boolean; rolledBackTo?: string | null; delivery?: { channel: string; ok: boolean; error?: string }[] }

const TYPES: Record<string, { name: string; says: (n: (k: string) => number) => string; params: [string, string, number][] }> = {
  review_waiting: { name: 'A review waits too long', says: (n) => `Something has waited for a person for more than ${plural(n('hours'), 'hour')}. Review uses the same limit.`, params: [['hours', 'Hours a review may wait', 24]] },
  success_drop: { name: 'Success rate drops', says: (n) => `The live version finishes ${plural(n('dropPoints'), 'point')} less often than the one before it, over at least ${plural(n('minRuns'), 'run')} of each.`, params: [['dropPoints', 'Drop in points', 5], ['minRuns', 'Runs needed of each version', 5]] },
  time_doubling: { name: 'Runs take much longer', says: (n) => `A step takes ${n('factor')} times as long as in the version before, over at least ${plural(n('minRuns'), 'run')} of each.`, params: [['factor', 'Times as long', 2], ['minRuns', 'Runs needed of each version', 5]] },
  connection_failures: { name: 'A connection keeps failing', says: (n) => `One connection fails ${plural(n('count'), 'time')} within ${plural(n('windowMinutes'), 'minute')}.`, params: [['count', 'Failures', 3], ['windowMinutes', 'Within minutes', 60]] },
  budget: { name: 'A budget is nearly used', says: () => 'Spend reaches the warning you set on the Cost screen.', params: [] },
}
const inWords = (type: string, params: Record<string, number>) => {
  const t = TYPES[type]
  return t ? t.says((k) => params[k] ?? t.params.find((p) => p[0] === k)?.[2] ?? 0) : ''
}
const tells = (r: Rule) => {
  const to = r.channels.flatMap((c) => (c.kind === 'email' ? [`emails ${c.to?.join(', ')}`] : c.kind === 'slack' ? ['posts to Slack'] : []))
  if (r.autoRollback) to.push('puts the previous version back live')
  return to.length ? `Also ${to.join(' and ')}.` : ''
}

export function Alerts({ canEdit }: { canEdit: boolean }) {
  const { nameOf } = useWorkflowNames()
  const rules = useGet<Rule[]>('/v1/alert-rules')
  const [show, setShow] = useState<'open' | 'all'>('open')
  const alerts = useGet<Fired[]>(`/v1/alerts?limit=100${show === 'open' ? '&open=true' : ''}`, { every: 10000 })
  const all = useGet<Fired[]>('/v1/alerts?limit=100&open=true', { every: 10000 })
  const reload = () => (rules.reload(), alerts.reload(), all.reload())
  const notices = useGet<NoticeView>(canEdit ? '/v1/review-notices' : null)
  const { busy, act } = useAct(reload)
  const [removing, setRemoving] = useState<Rule>()
  const [editing, setEditing] = useState<Rule>()
  const [adding, setAdding] = useState(false)
  const open = all.data?.length ?? 0
  const on = (rules.data ?? []).filter((r) => r.enabled).length
  const says = !all.data || !rules.data ? undefined : `${open ? `${plural(open, 'alert')} to look at.` : 'Nothing to look at.'} ${on ? `${plural(on, 'rule')} ${on === 1 ? 'is' : 'are'} watching, every minute.` : 'No rule is on, so nothing is being watched.'}`
  return (
    <>
      <PageHeader title="Alerts" description={says ?? null} actions={<>
        <Button loading={busy === 'eval'} onClick={() => act('eval', async () => { const r = await POST('/v1/alerts/evaluate'); toast(r.length ? `${plural(r.length, 'new alert')}.` : 'Checked. Nothing to report.') }, undefined)}>Check now</Button>
        {canEdit && <Button variant="primary" onClick={() => setAdding(true)}>Add a rule</Button>}
      </>} />

      <Section id="fired" title="What happened" actions={<Segmented label="Show" value={show} onChange={setShow} options={[{ value: 'open', label: 'New', count: all.data && open }, { value: 'all', label: 'All' }]} />}>
        <Async state={alerts} what="alerts" rows={4}>{() => alerts.data!.length === 0 ? <EmptyState title={show === 'open' ? 'Nothing to look at' : 'No alerts yet'}>{show === 'open' ? 'You have seen every alert.' : 'When a rule finds something, it shows here with what it found and when.'}</EmptyState> : (
          <ul className="ql">
            {alerts.data!.map((a) => (
              <li key={a.id}><div className="ql-row">
                <span className="ql-what">
                  <b style={a.acknowledged ? { fontWeight: 400 } : undefined}>{TYPES[a.type]?.name ?? (a.type === 'mail_intake' ? 'Mail could not be taken in' : a.type)}</b>
                  <span>{a.message}</span>
                  {a.delivery?.filter((d) => !d.ok).map((d) => <span key={d.channel} className="small cx-bad">Not sent by {d.channel}: {d.error}</span>)}
                  {a.rolledBackTo && <span className="small cx-warn">The previous version was put back live.</span>}
                  <span className="small muted ql-links"><span title={exact(a.firedAt)}>{ago(a.firedAt)}</span>{a.workflow && <><a href={`#/runs?workflow=${a.workflow}`}>Runs of {nameOf(a.workflow)}</a><a href={`#/deployments/${a.workflow}`}>Its versions</a></>}</span>
                </span>
                {!a.acknowledged && <Button size="sm" loading={busy === a.id} onClick={() => act(a.id, () => POST(`/v1/alerts/${a.id}/ack`), 'Marked as seen.')}>Mark as seen</Button>}
              </div></li>
            ))}
          </ul>
        )}</Async>
      </Section>

      <Section id="rules" title="What is being watched" hint={canEdit ? undefined : 'Only the agency owner changes these.'}>
        <Async state={rules} what="alert rules" rows={3}>{() => rules.data!.length === 0 ? <EmptyState title="No rules yet" action={canEdit && <Button onClick={() => setAdding(true)}>Add a rule</Button>}>Start with "A review waits too long", so that nothing sits unanswered.</EmptyState> : (
          <ul className="ql">
            {rules.data!.map((r) => (
              <li key={r.id}><div className="ql-row" data-off={!r.enabled}>
                <span className="ql-what">
                  <b>{TYPES[r.type]?.name ?? r.type}{r.enabled ? '' : ' (off)'}</b>
                  <span className="small muted">{r.workflow && r.workflow !== '*' ? `${nameOf(r.workflow)}: ` : ''}{inWords(r.type, r.params)} {tells(r)}</span>
                </span>
                {canEdit && (
                  <span className="row">
                    {(TYPES[r.type]?.params.length ?? 0) > 0 && <Button size="sm" variant="quiet" onClick={() => setEditing(r)}>Change limits</Button>}
                    <Button size="sm" loading={busy === r.id} onClick={() => act(r.id, () => PUT(`/v1/alert-rules/${r.id}`, { enabled: !r.enabled }), r.enabled ? 'Turned off.' : 'Turned on.')}>{r.enabled ? 'Turn off' : 'Turn on'}</Button>
                    <IconButton icon="trash" size="sm" label={`Remove the rule ${TYPES[r.type]?.name ?? r.type}`} onClick={() => setRemoving(r)} />
                  </span>
                )}
              </div></li>
            ))}
          </ul>
        )}</Async>
      </Section>

      {canEdit && <ReviewNotices state={notices} />}
      {adding && <NewRule onClose={() => setAdding(false)} onCreated={() => { setAdding(false); reload() }} slackReady={!!notices.data?.slack.configured} />}
      {editing && <EditParams r={editing} onClose={() => setEditing(undefined)} onDone={() => { setEditing(undefined); reload() }} />}
      {removing && (
        <Confirm title="Remove this alert rule?" confirm="Remove the rule" danger busy={busy === removing.id} onCancel={() => setRemoving(undefined)} onConfirm={async () => { if (await act(removing.id, () => DEL(`/v1/alert-rules/${removing.id}`), 'Rule removed.')) setRemoving(undefined) }}>
          <p>{TYPES[removing.type]?.name ?? removing.type}{removing.workflow ? ` on ${nameOf(removing.workflow)}` : ''} stops being watched. Alerts it already raised stay in the list.</p>
        </Confirm>
      )}
    </>
  )
}

function EditParams({ r, onClose, onDone }: { r: Rule; onClose: () => void; onDone: () => void }) {
  const [v, setV] = useState<Record<string, string>>(Object.fromEntries(TYPES[r.type].params.map(([k, , d]) => [k, String(r.params[k] ?? d)])))
  const { busy, act } = useAct(onDone)
  const params = Object.fromEntries(Object.entries(v).map(([k, x]) => [k, Number(x)]))
  const bad = Object.values(params).some((x) => !(x > 0))
  return (
    <Dialog as="form" size="sm" title={TYPES[r.type].name} description={bad ? 'Every limit has to be above zero.' : inWords(r.type, params)} onClose={onClose} busy={!!busy}
      onSubmit={() => { if (!bad) void act('p', () => PUT(`/v1/alert-rules/${r.id}`, { params }), 'Limits saved.') }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={bad}>Save the limits</Button></>}>
      {TYPES[r.type].params.map(([k, label]) => <Field key={k} label={label}><Input type="number" min={1} step="any" value={v[k]} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></Field>)}
    </Dialog>
  )
}

function NewRule({ onClose, onCreated, slackReady }: { onClose: () => void; onCreated: () => void; slackReady: boolean }) {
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
  const bad = badEmail || Object.values(params).some((x) => !(x > 0))
  const create = () => act('create', () => POST('/v1/alert-rules', { type, ...(workflow ? { workflow } : {}), params, channels: [{ kind: 'console' }, ...(email.trim() ? [{ kind: 'email', to: [email.trim()] }] : []), ...(slack && slackReady ? [{ kind: 'slack' }] : [])], ...(rollback && canRoll ? { autoRollback: true } : {}) }), 'Rule added.')
  return (
    <Dialog as="form" title="Add a rule" description="You are told when this happens. A rule then stays quiet for a while, so one problem does not send a hundred messages." onClose={onClose} busy={!!busy} onSubmit={() => { if (!bad) void create() }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={bad}>Add the rule</Button></>}>
      <Field label="Watch for" help={inWords(type, params)}><Select value={type} onChange={(e) => { setType(e.target.value); setV({}); setRollback(false) }}>{Object.entries(TYPES).map(([k, x]) => <option key={k} value={k}>{x.name}</option>)}</Select></Field>
      {meta.params.length > 0 && <div className="form-grid">{meta.params.map(([k, label, d]) => <Field key={k} label={label}><Input type="number" min={1} step="any" value={v[k] ?? String(d)} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></Field>)}</div>}
      <label className="field">Workflow<WorkflowSelect value={workflow} onChange={setWorkflow} anyLabel="All workflows" /></label>
      <Field label="Also email" optional help="Every alert shows on this screen. Email needs a mail server." error={badEmail ? 'That does not look like an email address.' : undefined}><Input type="text" inputMode="email" autoComplete="off" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ops@example.com" /></Field>
      <label className="check-row"><input type="checkbox" checked={slack && slackReady} disabled={!slackReady} onChange={(e) => setSlack(e.target.checked)} /><span>Also post to Slack{slackReady ? '' : <><br /><span className="small muted">Set up Slack first, under "When a run waits for a person".</span></>}</span></label>
      {canRoll && <label className="check-row"><input type="checkbox" checked={rollback} onChange={(e) => setRollback(e.target.checked)} /><span>Put the previous version back live when this happens</span></label>}
    </Dialog>
  )
}
