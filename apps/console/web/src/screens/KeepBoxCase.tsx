import { useState } from 'react'
import { ApiError, POST } from '../api'
import { Spinner, confirmDialog, toast } from '../ui'

interface CaseCheck { name: string; status: 'pass' | 'fail' | 'not run'; detail: string }
/** Keeps what this box got and gave as a real test case of the box: its code must keep giving this answer, in every Build too. */
export function KeepBoxCase({ runId, n }: { runId: string; n: { nodeId: string; visit: number } }) {
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<{ added: boolean; name: string; file: string; checks: CaseCheck[] }>()
  const keep = async () => {
    setBusy(true)
    try {
      const save = (more: { keepHiddenValues?: boolean } = {}) => POST<{ added: boolean; name: string; file: string; checks: CaseCheck[] }>(`/api/runs/${runId}/boxes/${n.nodeId}/case`, { visit: n.visit, ...more })
      const r = await save().catch(async (e) => {
        if (!(e instanceof ApiError && e.body?.hiddenValues)) throw e
        const yes = await confirmDialog({ title: 'Write the hidden values into the project?', body: <p>{e.message}</p>, confirmLabel: 'Keep the real values', tone: 'danger' })
        return yes ? save({ keepHiddenValues: true }) : undefined
      })
      if (!r) return
      setDone(r)
      toast(r.added ? `Kept as the test case "${r.name}".` : `This input is already the test case "${r.name}".`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  const mine = done?.checks.find((c) => c.name.endsWith(`real case "${done.name}"`))
  return (
    <div className="row small" style={{ gap: 'var(--s2)', flexWrap: 'wrap' }}>
      {!done && <button type="button" className="sm quiet" title="Its code, now and after every Build, must give this same answer for this input" onClick={() => void keep()} disabled={busy}>{busy ? <Spinner /> : 'Keep as a test case of this step'}</button>}
      {done && <span>Kept in <code>{done.file}</code>.{mine ? ` With the code as it is: ${mine.status === 'pass' ? 'gives the same answer.' : mine.status === 'fail' ? `differs. ${mine.detail}` : `not run. ${mine.detail}`}` : ''}</span>}
    </div>
  )
}
