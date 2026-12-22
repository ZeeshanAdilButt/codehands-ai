import { useState } from 'react'
import { DEL, POST, useGet } from '../api'
import { DataTable, PageHead, Spinner, type Column } from '../ui'
import { Async, Confirm, EmptyState, Section, Tag, WorkflowSelect, cronWords, ago, everyWords, exact, useAct, whenRel } from '../operate-ui'

interface Sched { id: string; workflow: string; name: string; kind: string; cron: string | null; intervalSeconds: number | null; timezone: string; customer: string | null; missedPolicy: string; maxCatchUp: number; paused: boolean; nextRunAt: string | null; lastRunAt: string | null }

const MISSED: Record<string, [string, string]> = {
  run_one: ['Run once', 'If the server was off, run once when it is back, not once per missed time.'],
  skip: ['Skip', 'If the server was off, skip what was missed and wait for the next time.'],
  catch_up: ['Catch up', 'If the server was off, run every missed time, up to a limit.'],
}
const PRESETS: [string, string][] = [['every15', 'Every 15 minutes'], ['hourly', 'Every hour'], ['daily', 'Every day at a time'], ['weekdays', 'Every weekday at a time'], ['custom-cron', 'A cron line'], ['custom-seconds', 'Every N seconds']]

export function Schedules() {
  const list = useGet<Sched[]>('/v1/schedules', { every: 8000 })
  const { busy, act } = useAct(list.reload)
  const [removing, setRemoving] = useState<Sched>()
  const cols: Column<Sched>[] = [
    { key: 'name', header: 'Name', primary: true, sort: (s) => s.name, cell: (s) => <><b>{s.name}</b> {s.paused ? <Tag tone="w">Paused</Tag> : <Tag tone="g">Active</Tag>}{s.customer && <div className="small muted">for {s.customer}</div>}</> },
    { key: 'wf', header: 'Workflow', sort: (s) => s.workflow, cell: (s) => <a href={`#/runs?workflow=${s.workflow}&trigger=schedule`} title="See the runs this schedule started">{s.workflow}</a> },
    { key: 'when', header: 'When', cell: (s) => <>{timing(s)}<div className="small muted">{s.timezone}</div></> },
    { key: 'next', header: 'Next run', sort: (s) => s.nextRunAt, cell: (s) => <span className="op-num" title={exact(s.nextRunAt)}>{s.paused ? <span className="muted">Not while paused</span> : whenRel(s.nextRunAt)}</span> },
    { key: 'last', header: 'Last run', secondary: true, cell: (s) => <span className="op-num muted" title={exact(s.lastRunAt)}>{s.lastRunAt ? ago(s.lastRunAt) : 'Never'}</span> },
    { key: 'missed', header: 'If the server was off', secondary: true, cell: (s) => <span className="small" title={MISSED[s.missedPolicy]?.[1]}>{MISSED[s.missedPolicy]?.[0] ?? s.missedPolicy}</span> },
  ]
  return (
    <>
      <PageHead title="Schedules" sub={"Start a workflow on a timer. The server looks every 15 seconds, and each schedule says what to do about times missed while it was off."} />
      <Section flush id="list" title="Your schedules">
        <Async state={list} what="schedules" rows={4}>{() => list.data!.length === 0 ? (
          <EmptyState title="No schedules yet">Good first ones: a morning check of yesterday's failures, or a nightly sync from a system that cannot call you. Add one below.</EmptyState>
        ) : (
          <DataTable<Sched> caption="Schedules" rows={list.data!} rowKey={(x) => x.id} columns={cols} actions={(s) => <Actions s={s} busy={busy} act={act} onRemove={setRemoving} />} />
        )}</Async>
      </Section>
      <NewSchedule onCreated={list.reload} />
      {removing && (
        <Confirm title={`Remove the schedule "${removing.name}"?`} confirm="Remove it" danger busy={busy === removing.id} onCancel={() => setRemoving(undefined)} onConfirm={async () => { if (await act(removing.id, () => DEL(`/v1/schedules/${removing.id}`), 'Schedule removed.')) setRemoving(undefined) }}>
          <p>{removing.workflow} stops starting from this timer. Runs it already started are kept. This cannot be undone, but you can add the schedule again.</p>
        </Confirm>
      )}
    </>
  )
}

const timing = (s: Sched) => (s.cron ? cronWords(s.cron) : everyWords(s.intervalSeconds ?? 0))

function Actions({ s, busy, act, onRemove }: { s: Sched; busy?: string; act: ReturnType<typeof useAct>['act']; onRemove: (s: Sched) => void }) {
  return (
    <span className="row">
      <button className="sm" disabled={busy === s.id} onClick={() => act(s.id, () => POST(`/v1/schedules/${s.id}/${s.paused ? 'resume' : 'pause'}`), s.paused ? 'Resumed.' : 'Paused. It will not start anything until you resume it.')}>{s.paused ? 'Resume' : 'Pause'}</button>
      <button className="sm op-danger" disabled={busy === s.id} onClick={() => onRemove(s)}>Remove</button>
    </span>
  )
}

function NewSchedule({ onCreated }: { onCreated: () => void }) {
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
  const missing = !f.workflow ? 'Pick a workflow.' : !f.name.trim() ? 'Give the schedule a name.' : tooFast ? 'The interval must be at least 60 seconds.' : badJson ? 'The input is not valid JSON.' : ''
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
  const show = async () => {
    setError(undefined)
    try { setPreview((await POST('/v1/schedules/preview', { ...timingOf(), timezone: tz, count: 5 })).next) } catch (e) { setError((e as Error).message); setPreview(undefined) }
  }
  const create = async () => {
    const ok = await act('create', () => POST('/v1/schedules', { workflow: f.workflow, name: f.name.trim(), ...timingOf(), timezone: tz, missedPolicy: f.missed, ...(f.customer.trim() ? { customer: f.customer.trim() } : {}), input }), 'Schedule created.')
    if (ok) { setPreview(undefined); setF({ ...f, name: '' }) }
  }
  return (
    <Section id="new-sch" title="New schedule" hint={`Times use your time zone, ${tz}.`}>
      <div className="form-grid">
        <label className="field">Workflow<WorkflowSelect value={f.workflow} onChange={(v) => setF({ ...f, workflow: v })} /></label>
        <label className="field">Name<input type="text" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Morning check" /></label>
        <label className="field">How often<select value={f.preset} onChange={(e) => { setF({ ...f, preset: e.target.value }); setPreview(undefined) }}>{PRESETS.map((p) => <option key={p[0]} value={p[0]}>{p[1]}</option>)}</select></label>
        {(f.preset === 'daily' || f.preset === 'weekdays') && <label className="field">At<input type="time" value={f.time} onChange={(e) => setF({ ...f, time: e.target.value })} /></label>}
        {f.preset === 'custom-cron' && <label className="field">Cron line (minute hour day month weekday)<input type="text" value={f.cron} onChange={(e) => setF({ ...f, cron: e.target.value })} /></label>}
        {f.preset === 'custom-seconds' && <label className="field">Seconds between runs (at least 60)<input type="number" min={60} value={f.seconds} onChange={(e) => setF({ ...f, seconds: e.target.value })} /></label>}
        <label className="field">If the server was off<select value={f.missed} onChange={(e) => setF({ ...f, missed: e.target.value })}>{Object.entries(MISSED).map(([k, v]) => <option key={k} value={k}>{v[0]}</option>)}</select></label>
        <label className="field">For a customer (optional)<input type="text" value={f.customer} onChange={(e) => setF({ ...f, customer: e.target.value })} placeholder="acme" /></label>
      </div>
      <p className="op-note">{MISSED[f.missed][1]}</p>
      <label className="field">Input every run starts with (JSON)<textarea className="mono" rows={3} value={f.input} onChange={(e) => setF({ ...f, input: e.target.value })} aria-invalid={badJson} /></label>
      {error && <div className="notice bad" role="alert">{error}</div>}
      {preview && <div className="notice" role="status"><b>The next runs:</b> {preview.map((p, i) => <span key={p}>{i ? ', ' : ' '}{new Date(p).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</span>)}</div>}
      <div className="row"><button onClick={show} disabled={tooFast}>Show the next runs</button><button className="pri" disabled={!!missing || busy === 'create'} onClick={create}>{busy === 'create' ? <Spinner /> : 'Create the schedule'}</button>{missing && <span className="small muted">{missing}</span>}</div>
    </Section>
  )
}
