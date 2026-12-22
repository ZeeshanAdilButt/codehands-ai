import { useEffect, useState } from 'react'
import { GET } from './api'
import { Spinner } from './ui'

export const clock = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`
}

/** Polls what the provider is doing for one interview, once a second, while a turn runs. */
export function useProgress(id: string, on: boolean) {
  const [p, setP] = useState<{ busy: boolean; events: { at: number; text: string }[]; elapsedMs: number }>()
  useEffect(() => {
    if (!on) return setP(undefined)
    let alive = true
    const tick = () => GET(`/api/interviews/${id}/progress`).then((r) => alive && setP(r)).catch(() => {})
    tick()
    const t = setInterval(tick, 1000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [id, on])
  return p
}

/**
 * Shown while the builder thinks: the real elapsed time, what the provider reported so far, and an honest note
 * about why a CLI takes long. The progress lines come from the program's own output, nothing is made up.
 */
export function TurnProgress({ id, provider, continued, what = 'Thinking' }: { id: string; provider: string | null; continued: boolean; what?: string }) {
  const p = useProgress(id, true)
  const [t0] = useState(Date.now())
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [])
  const cli = provider === 'claude-cli' || provider === 'codex-cli'
  const events = (p?.events ?? []).slice(-4)
  return (
    <div className="thinking" role="status" aria-live="polite">
      <div className="thinking-head"><Spinner label={what} /><span>{what}</span><span className="muted" style={{ fontWeight: 400 }} data-testid="elapsed">{clock(now - t0)}</span></div>
      {events.length > 0 && (
        <ul className="progress">{events.map((e, i) => <li key={i} className={i === events.length - 1 ? 'now' : ''}><span className="muted nowrap">{clock(e.at)}</span><span>{e.text}</span></li>)}</ul>
      )}
      <span className="small muted">
        {cli
          ? continued
            ? 'This continues the conversation the program already has, so only your new message is sent. The time still depends on the model and your machine.'
            : 'The first turn can take one to three minutes: the program reads the whole context and the model writes the whole reply. Later turns send only what changed.'
          : 'Waiting for the model to answer. The time depends on the model.'}
      </span>
    </div>
  )
}
