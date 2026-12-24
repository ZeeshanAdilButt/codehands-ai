import { useState } from 'react'
import { PUT, useGet } from '../api'
import { Button, Fact, Facts, Field, Input, PageHeader, confirmDialog } from '../ui'
import { Async, ago, exact, plural, useAct } from '../operate-ui'

interface Purge { at: string; actor: string; trigger: 'schedule' | 'manual'; runs: number; files: number; fullDays?: number; keptDays?: number }
interface View { enabled: boolean; fullDays: number; keptDays: number; updatedBy: string | null; updatedAt: string | null; lastRunAt: string | null; purges: Purge[] }

/** How long this workspace keeps what its runs read and wrote, and what has been removed. */
export function Retention() {
  const view = useGet<View>('/v1/retention', { every: 60_000 })
  const v = view.data
  const says = !v ? undefined : v.enabled ? `Run data in this workspace is removed ${plural(v.fullDays, 'day')} after a run ends.` : 'Run data in this workspace is kept for good. Nothing is removed by itself.'
  return (
    <>
      <PageHeader title="Data retention" description={says ?? null} />
      <Async state={view} what="data retention" rows={4}>{() => <Form view={view.data!} reload={view.reload} />}</Async>
    </>
  )
}

function Form({ view, reload }: { view: View; reload: () => void }) {
  const [on, setOn] = useState(view.enabled)
  const [full, setFull] = useState(String(view.fullDays))
  const [kept, setKept] = useState(String(view.keptDays))
  const { busy, act } = useAct(reload)
  const fullDays = Number(full)
  const keptDays = Number(kept)
  const whole = (n: number) => Number.isInteger(n) && n >= 1 && n <= 3650
  const problem = !whole(fullDays) || !whole(keptDays) ? 'Give whole numbers of days from 1 to 3650.' : keptDays < fullDays ? 'The second number cannot be smaller than the first.' : ''
  const dirty = on !== view.enabled || fullDays !== view.fullDays || keptDays !== view.keptDays
  const removesMore = on && (!view.enabled || fullDays < view.fullDays || keptDays < view.keptDays)

  const save = async () => {
    if (removesMore && !(await confirmDialog({
      title: 'Remove old run data?',
      body: <p>Within a few minutes, the data of runs that ended more than {plural(fullDays, 'day')} ago is removed ({plural(keptDays, 'day')} for reviewed runs and test cases), and from then on as runs get that old. It cannot be brought back. Test cases saved from those runs can no longer be checked. Rows in the client's own data tables stay.</p>,
      confirmLabel: 'Turn it on',
      tone: 'danger',
    }))) return
    await act('save', () => PUT('/v1/retention', { enabled: on, fullDays, keptDays }), on ? 'Saved. Old data is removed from now on.' : 'Saved. Nothing is removed by itself.')
  }

  return (
    <Facts>
      <Fact title="Remove old run data" hint={view.updatedBy ? <>Changed by {view.updatedBy} <span title={exact(view.updatedAt)}>{ago(view.updatedAt)}</span>.</> : undefined}>
        <label className="check-row"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> Remove old data automatically</label>
        <div className="form-grid">
          <Field label="Days after a run ends"><Input type="number" min={1} max={3650} disabled={!on} value={full} onChange={(e) => setFull(e.target.value)} /></Field>
          <Field label="Days for reviewed runs and test cases"><Input type="number" min={1} max={3650} disabled={!on} value={kept} onChange={(e) => setKept(e.target.value)} /></Field>
        </div>
        <div className="row">
          <Button variant="primary" loading={busy === 'save'} disabled={!dirty || !!problem} onClick={() => void save()}>Save</Button>
          {problem && <span className="small cx-warn">{problem}</span>}
        </div>
      </Fact>
      <Fact title="What goes"><p>The inputs, outputs, recorded calls, review data and uploaded files of a run. It cannot be replayed after that, and a test case saved from it is left out of the score.</p></Fact>
      <Fact title="What stays"><p>That it ran, its status, cost, timings and error message. Rows that a workflow wrote into a client's own data tables are never removed here.</p></Fact>
      <Fact title="Removed so far" hint={view.enabled && view.lastRunAt ? <>Last checked <span title={exact(view.lastRunAt)}>{ago(view.lastRunAt)}</span>.</> : undefined}>
        {view.purges.length === 0 ? <p className="muted">Nothing has been removed yet.</p> : (
          <ul className="ql">
            {view.purges.map((x) => (
              <li key={x.at} style={{ padding: 'var(--s2) 0', display: 'block' }}>
                {plural(x.runs, 'run')} and {plural(x.files, 'file')}{x.fullDays ? `, older than ${plural(x.fullDays, 'day')}` : ''} <span className="muted" title={exact(x.at)}>{ago(x.at)}{x.trigger === 'schedule' ? '' : `, asked for by ${x.actor}`}</span>
              </li>
            ))}
          </ul>
        )}
      </Fact>
    </Facts>
  )
}
