import { useState } from 'react'
import { PATCH, POST, useGet } from './api'
import { Button, Chip, confirmDialog, toast } from './ui'
import { startersFor, type ScheduleRow, type Starter, type TriggerRow } from './starters'
import { cronWords, everyWords } from './operate-ui'

type Schedule = ScheduleRow & { cron: string | null; intervalSeconds: number | null }

/** Pause or resume one starter, after saying what that means. True when it changed. */
export async function toggleStarter(x: Starter): Promise<boolean> {
  const resume = !x.on
  const ok = await confirmDialog({
    title: `${resume ? 'Resume' : 'Pause'} ${x.name}?`,
    body: <p>{!resume ? `Nothing new starts from this ${x.type}. Runs already going carry on.`
      : x.type === 'trigger' && x.trigger.kind === 'email' ? 'Mail that arrived while this was paused will be processed now.'
        : `New runs start from this ${x.type} again.`}</p>,
    confirmLabel: resume ? 'Resume' : 'Pause',
  })
  if (!ok) return false
  try {
    if (x.type === 'trigger') await PATCH(`/v1/sources/${encodeURIComponent(x.name)}`, { enabled: resume })
    else await POST(`/v1/schedules/${x.schedule.id}/${resume ? 'resume' : 'pause'}`)
    toast(resume ? `${x.name} resumed.` : `${x.name} paused.`)
    return true
  } catch (e) {
    toast((e as Error).message, true)
    return false
  }
}

export function useStarters(workflow: string | undefined) {
  const sources = useGet<TriggerRow[]>(workflow ? '/v1/sources' : null)
  const schedules = useGet<Schedule[]>(workflow ? `/v1/schedules?workflow=${encodeURIComponent(workflow)}` : null)
  return {
    list: sources.data && schedules.data ? startersFor(workflow!, sources.data, schedules.data) : undefined,
    error: sources.error ?? schedules.error,
    reload: () => (sources.reload(), schedules.reload()),
  }
}

const what = (x: Starter) => {
  if (x.type === 'trigger') return x.trigger.kind === 'email' ? 'when an email arrives' : x.trigger.kind === 'webhook' ? 'when another system calls' : x.trigger.kind
  const s = x.schedule as Schedule
  return (s.cron ? cronWords(s.cron) : everyWords(s.intervalSeconds ?? 0)).replace(/^E/, 'e')
}

/** The starters of a workflow, one per line, with Pause and Resume when `onToggle` is given. */
export function StarterList({ list, onToggle }: { list: Starter[]; onToggle?: (x: Starter) => void }) {
  const [busy, setBusy] = useState<string>()
  return (
    <div className="list">
      {list.map((x) => (
        <div key={x.key} className="list-item" style={{ justifyContent: 'space-between', gap: 'var(--s2)' }}>
          <span className="row" style={{ gap: 'var(--s2)', minWidth: 0 }}><b style={{ overflowWrap: 'anywhere' }}>{x.name}</b><span className="small muted">{what(x)}</span>{!x.on && <Chip tone="w">Paused</Chip>}</span>
          {onToggle && <Button size="sm" loading={busy === x.key} onClick={async () => { setBusy(x.key); try { await onToggle(x) } finally { setBusy(undefined) } }}>{x.on ? 'Pause' : 'Resume'}</Button>}
        </div>
      ))}
    </div>
  )
}
