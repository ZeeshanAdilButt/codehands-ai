import { useState } from 'react'
import { DEL, POST, useGet } from '../api'
import { Button, DataTable, Dialog, Field, IconButton, Input, PageHeader, Select, type Column } from '../ui'
import { Async, Confirm, EmptyState, WorkflowSelect, cronWords, ago, everyWords, exact, plural, useAct, whenRel } from '../operate-ui'
import { useWorkflowNames } from '../workflow-names'

interface Sched { id: string; workflow: string; name: string; kind: string; cron: string | null; intervalSeconds: number | null; timezone: string; customer: string | null; missedPolicy: string; maxCatchUp: number; paused: boolean; nextRunAt: string | null; lastRunAt: string | null }

const MISSED: Record<string, [string, string]> = {
  run_one: ['Run once', 'Runs once when the server is back, however many times it missed.'],
  skip: ['Skip', 'Waits for the next time.'],
  catch_up: ['Catch up', 'Runs every time it missed, up to a limit.'],
}
const PRESETS: [string, string][] = [['every15', 'Every 15 minutes'], ['hourly', 'Every hour'], ['daily', 'Every day at a time'], ['weekdays', 'Every weekday at a time'], ['custom-seconds', 'Every so many seconds'], ['custom-cron', 'A cron line']]

export function Schedules() {
  const { nameOf } = useWorkflowNames()
  const list = useGet<Sched[]>('/v1/schedules', { every: 8000 })
  const { busy, act } = useAct(list.reload)
  const [removing, setRemoving] = useState<Sched>()
  const [adding, setAdding] = useState(false)
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone
  const all = list.data ?? []
  const next = all.filter((s) => !s.paused && s.nextRunAt).sort((a, b) => a.nextRunAt!.localeCompare(b.nextRunAt!))[0]
  const paused = all.filter((s) => s.paused).length
  const says = !list.data ? undefined : !all.length ? 'Nothing starts on a timer yet.' : next ? `${next.name} runs next, ${whenRel(next.nextRunAt)}.${paused ? ` ${plural(paused, 'schedule')} ${paused === 1 ? 'is' : 'are'} paused.` : ''}` : 'Every schedule is paused, so nothing starts on a timer.'
  const cols: Column<Sched>[] = [
    { key: 'name', header: 'Schedule', primary: true, sort: (s) => s.name, cell: (s) => <><b>{s.name}</b>{s.customer && <span className="muted"> for {s.customer}</span>}</> },
    { key: 'wf', header: 'Starts', sort: (s) => s.workflow, cell: (s) => <a href={`#/runs?workflow=${s.workflow}&trigger=schedule`} title="See the runs this schedule started">{nameOf(s.workflow)}</a> },
    { key: 'when', header: 'When', cell: (s) => <span>{timing(s)}{s.timezone !== here && <span className="muted">, {s.timezone}</span>}</span> },
    { key: 'next', header: 'Next run', sort: (s) => s.nextRunAt, cell: (s) => s.paused ? <span className="cx-warn">Paused</span> : <span className="op-num" title={exact(s.nextRunAt)}>{whenRel(s.nextRunAt)}</span> },
    { key: 'last', header: 'Last run', secondary: true, cell: (s) => <span className="op-num muted" title={exact(s.lastRunAt)}>{s.lastRunAt ? ago(s.lastRunAt) : 'Never'}</span> },
    { key: 'missed', header: 'If the server was off', secondary: true, cell: (s) => <span className="muted" title={MISSED[s.missedPolicy]?.[1]}>{MISSED[s.missedPolicy]?.[0] ?? s.missedPolicy}</span> },
  ]
  return (
    <>
      <PageHeader title="Schedules" description={says ?? null} actions={<Button variant="primary" onClick={() => setAdding(true)}>Add a schedule</Button>} />
      <Async state={list} what="schedules" rows={4}>{() => all.length === 0 ? (
        <EmptyState title="No schedules yet" action={<Button onClick={() => setAdding(true)}>Add a schedule</Button>}>Good first ones: a check of yesterday's failures every morning, or a nightly copy from a system that cannot call you.</EmptyState>
      ) : (
        <DataTable<Sched> caption="Schedules" rows={all} rowKey={(x) => x.id} columns={cols} actions={(s) => (
          <span className="row">
            <Button size="sm" loading={busy === s.id} onClick={() => act(s.id, () => POST(`/v1/schedules/${s.id}/${s.paused ? 'resume' : 'pause'}`), s.paused ? 'Resumed.' : 'Paused. It will not start anything until you resume it.')}>{s.paused ? 'Resume' : 'Pause'}</Button>
            <IconButton icon="trash" size="sm" label={`Remove ${s.name}`} disabled={busy === s.id} onClick={() => setRemoving(s)} />
          </span>
        )} />
      )}</Async>
      {adding && <NewSchedule onClose={() => setAdding(false)} onCreated={() => { setAdding(false); list.reload() }} />}
      {removing && (
        <Confirm title={`Remove the schedule "${removing.name}"?`} confirm="Remove it" danger busy={busy === removing.id} onCancel={() => setRemoving(undefined)} onConfirm={async () => { if (await act(removing.id, () => DEL(`/v1/schedules/${removing.id}`), 'Schedule removed.')) setRemoving(undefined) }}>
          <p>{nameOf(removing.workflow)} stops starting from this timer. Runs it already started are kept. This cannot be undone, but you can add the schedule again.</p>
        </Confirm>
      )}
    </>
  )
}

const timing = (s: Sched) => (s.cron ? cronWords(s.cron) : everyWords(s.intervalSeconds ?? 0))

function NewSchedule({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [f, setF] = useState({ workflow: '', name: '', preset: 'daily', time: '09:00', cron: '0 9 * * 1-5', seconds: '3600', missed: 'run_one', customer: '', input: '{}' })
  const { busy, act } = useAct(onCreated)
  const [preview, setPreview] = useState<string[]>()
  const [error, setError] = useState<string>()
  const [h, m] = f.time.split(':').map((x) => String(Number(x) || 0))
  const timingOf = (): { cron?: string; intervalSeconds?: number } => f.preset === 'every15' ? { intervalSeconds: 900 } : f.preset === 'hourly' ? { intervalSeconds: 3600 } : f.preset === 'daily' ? { cron: `${m} ${h} * * *` } : f.preset === 'weekdays' ? { cron: `${m} ${h} * * 1-5` } : f.preset === 'custom-cron' ? { cron: f.cron } : { intervalSeconds: Number(f.seconds) }
  const tooFast = f.preset === 'custom-seconds' && !(Number(f.seconds) >= 60)
  let input: unknown
  let badJson = false
  try { input = JSON.parse(f.input || '{}') } catch { badJson = true }
  const ready = !!f.workflow && !!f.name.trim() && !tooFast && !badJson
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const show = async () => {
    setError(undefined)
    try { setPreview((await POST('/v1/schedules/preview', { ...timingOf(), timezone: tz, count: 5 })).next) } catch (e) { setError((e as Error).message); setPreview(undefined) }
  }
  const create = () => act('create', () => POST('/v1/schedules', { workflow: f.workflow, name: f.name.trim(), ...timingOf(), timezone: tz, missedPolicy: f.missed, ...(f.customer.trim() ? { customer: f.customer.trim() } : {}), input }), 'Schedule added.')
  return (
    <Dialog as="form" title="Add a schedule" description={`Times are in your time zone, ${tz}.`} onClose={onClose} busy={!!busy} onSubmit={() => { if (ready) void create() }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={!ready}>Add the schedule</Button></>}>
      <label className="field">Start this workflow<WorkflowSelect value={f.workflow} onChange={(v) => setF({ ...f, workflow: v })} /></label>
      <Field label="Name"><Input type="text" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Morning check" /></Field>
      <div className="form-grid">
        <Field label="How often"><Select value={f.preset} onChange={(e) => { setF({ ...f, preset: e.target.value }); setPreview(undefined) }}>{PRESETS.map((p) => <option key={p[0]} value={p[0]}>{p[1]}</option>)}</Select></Field>
        {(f.preset === 'daily' || f.preset === 'weekdays') && <Field label="At"><Input type="time" value={f.time} onChange={(e) => { setF({ ...f, time: e.target.value }); setPreview(undefined) }} /></Field>}
        {f.preset === 'custom-cron' && <Field label="Cron line" help="Minute, hour, day, month, weekday"><Input type="text" value={f.cron} onChange={(e) => { setF({ ...f, cron: e.target.value }); setPreview(undefined) }} /></Field>}
        {f.preset === 'custom-seconds' && <Field label="Seconds between runs" error={tooFast ? 'At least 60.' : undefined}><Input type="number" min={60} value={f.seconds} onChange={(e) => { setF({ ...f, seconds: e.target.value }); setPreview(undefined) }} /></Field>}
      </div>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {preview ? <p className="small muted" role="status">Next: {preview.map((p) => new Date(p).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })).join('; ')}.</p> : <div><Button size="sm" variant="quiet" onClick={show} disabled={tooFast}>Show the next runs</Button></div>}
      <Field label="If the server was off at that time" help={MISSED[f.missed][1]}><Select value={f.missed} onChange={(e) => setF({ ...f, missed: e.target.value })}>{Object.entries(MISSED).map(([k, v]) => <option key={k} value={k}>{v[0]}</option>)}</Select></Field>
      <details open={badJson || undefined}>
        <summary className="small muted">Customer and input</summary>
        <div className="col" style={{ gap: 'var(--s3)', marginTop: 'var(--s3)' }}>
          <Field label="For a customer" optional><Input type="text" value={f.customer} onChange={(e) => setF({ ...f, customer: e.target.value })} placeholder="acme" /></Field>
          <label className="field">What every run starts with, as JSON<textarea className="mono" rows={3} value={f.input} onChange={(e) => setF({ ...f, input: e.target.value })} aria-invalid={badJson} />{badJson && <span className="small cx-bad">This is not valid JSON.</span>}</label>
        </div>
      </details>
    </Dialog>
  )
}
