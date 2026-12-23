import { useState } from 'react'
import { PUT, useGet } from '../api'
import { PageHead, Spinner, confirmDialog } from '../ui'
import { Async, Section, ago, exact, plural, useAct } from '../operate-ui'

interface Purge { at: string; actor: string; trigger: 'schedule' | 'manual'; runs: number; files: number; fullDays?: number; keptDays?: number }
interface View { enabled: boolean; fullDays: number; keptDays: number; updatedBy: string | null; updatedAt: string | null; lastRunAt: string | null; purges: Purge[] }

/** How long this workspace keeps what its runs read and wrote, and what has been removed. */
export function Retention() {
  const view = useGet<View>('/v1/retention', { every: 60_000 })
  return (
    <>
      <PageHead title="Data retention" sub="How long the data of finished runs is kept in this client workspace. Set it per workspace." />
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
    <>
      <Section id="keep" title="Keep run data for" hint="Removed: the inputs, outputs, recorded calls, saved run state, review data and uploaded files of a run. Kept: that it ran, its status, cost, timings and error message. A run whose data is removed cannot be replayed, and a test case saved from it can no longer be checked: it is left out of the score. Rows that boxes wrote into a client's own data tables are never removed here.">
        <div className="col" style={{ gap: 'var(--s3)' }}>
          {!view.enabled && <div className="notice warn">Nothing is removed by itself yet: run data is kept until you turn this on.</div>}
          <label className="row"><input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> <span>Remove old data automatically</span></label>
          <div className="form-grid">
            <label className="field">Days after a run ends<input type="number" min={1} max={3650} value={full} onChange={(e) => setFull(e.target.value)} /></label>
            <label className="field">Days for reviewed runs and test cases<input type="number" min={1} max={3650} value={kept} onChange={(e) => setKept(e.target.value)} /></label>
          </div>
          <div className="row">
            <button className="pri" disabled={!dirty || !!problem || busy === 'save'} onClick={() => void save()}>{busy === 'save' ? <Spinner /> : 'Save'}</button>
            {problem && <span className="small muted">{problem}</span>}
          </div>
          {view.updatedBy && <p className="small muted">Last changed by {view.updatedBy}, <span title={exact(view.updatedAt)}>{ago(view.updatedAt)}</span>.{view.enabled && view.lastRunAt ? <> Last checked <span title={exact(view.lastRunAt)}>{ago(view.lastRunAt)}</span>.</> : null}</p>}
        </div>
      </Section>
      <Section id="removed" title="What was removed" hint="The latest removals in this workspace. Each one is also in the audit log, with the ids of the runs.">
        {view.purges.length === 0 ? <p className="muted small">Nothing has been removed yet.</p> : (
          <ul className="col" style={{ margin: 0, padding: 0, listStyle: 'none', gap: 'var(--s2)' }}>
            {view.purges.map((x) => (
              <li key={x.at} className="small op-wrap">
                <b title={exact(x.at)}>{ago(x.at)}</b>: data of {plural(x.runs, 'run')} and {plural(x.files, 'file')}
                {x.fullDays ? `, older than ${plural(x.fullDays, 'day')}` : ''}. {x.trigger === 'schedule' ? 'On schedule.' : `Asked for by ${x.actor}.`}
              </li>
            ))}
          </ul>
        )}
      </Section>
    </>
  )
}
