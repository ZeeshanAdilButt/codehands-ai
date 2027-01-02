import { useEffect, useState } from 'react'
import { POST, PUT, useGet } from './api'
import { Button, Chip, Dot, Icon, Skeleton } from './ui'

export interface Login { billing: 'api-key' | 'subscription' | 'unknown'; source: string; summary: string; howToSwitch?: string }
export interface Readiness {
  id: string; label: string; ready: boolean; refused?: boolean; detail: string; buildMode: string; login?: Login
  api?: { model: string; baseUrl?: string; source?: string; keyName: string }
}

/** Which login a provider uses and who pays for it, in one line. An API key is flagged so it is never a surprise on the bill. */
export function LoginNote({ login }: { login?: Login }) {
  if (!login) return null
  return (
    <div className="login small" data-billing={login.billing}>
      <Chip status={login.billing === 'api-key' ? 'warning' : login.billing === 'subscription' ? 'success' : undefined}>{login.billing === 'api-key' ? 'API key' : login.billing === 'subscription' ? 'Subscription' : 'Unknown'}</Chip>
      <span>{login.summary}</span>
      <span className="muted">Login: {login.source}.</span>
      {login.howToSwitch && <details style={{ flexBasis: '100%' }}><summary className="muted">How to switch</summary><p style={{ margin: 'var(--s1) 0 0' }}>{login.howToSwitch}</p></details>}
    </div>
  )
}
export interface AiView { providers: Readiness[]; pick: string | null; last: string | null; settings: any }

export function useAi() {
  return useGet<AiView>('/api/ai')
}

/**
 * The "Ask with" choice. Every place that asks an AI shows it. It lists the readiness of each option, remembers the last pick on
 * the server, says in one line who is billed, and (outside the compact form) lets the owner press Test to make one small real call.
 */
export function AskWith({ value, onChange, compact }: { value: string | null; onChange: (id: string) => void; compact?: boolean }) {
  const ai = useAi()
  const [test, setTest] = useState<Record<string, { ok: boolean; message: string; ms?: number } | 'busy'>>({})
  const providers = ai.data?.providers ?? []
  useEffect(() => {
    if (!value && ai.data?.pick) onChange(ai.data.pick)
  }, [ai.data?.pick, value])

  const pick = (id: string) => {
    onChange(id)
    PUT('/api/ai/last', { provider: id }).catch(() => {})
  }
  const cur = providers.find((p) => p.id === value)
  const runTest = async (id: string) => {
    setTest((t) => ({ ...t, [id]: 'busy' }))
    const r = await POST('/api/ai/test', { provider: id }).catch((e) => ({ ok: false, message: (e as Error).message }))
    setTest((t) => ({ ...t, [id]: r }))
  }
  const res = cur ? test[cur.id] : undefined

  if (!ai.data) return <div className="askwith"><Skeleton h={34} w="70%" /></div>
  const chips = (
    <div className="opts" role="radiogroup" aria-labelledby="askwith-label">
      {providers.map((p) => (
        <div
          key={p.id} className="opt" role="radio" tabIndex={p.ready ? 0 : -1} aria-checked={value === p.id} aria-disabled={!p.ready}
          title={p.detail}
          onClick={() => p.ready && pick(p.id)}
          onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && p.ready && (e.preventDefault(), pick(p.id))}
        >
          <Dot tone={p.ready ? 'g' : undefined} />
          {p.label}
          {!p.ready && <span className="sr"> (not ready)</span>}
        </div>
      ))}
    </div>
  )
  // in a conversation the choice is one line (who answers, who is billed); it opens to change the provider
  if (compact) {
    return (
      <details className="askwith compact" open={!cur}>
        <summary>
          <span className="provider-choice"><span id="askwith-label">Ask with</span> <b>{cur?.label ?? 'nothing ready'}</b></span>{' '}
          {cur?.login && <> <Chip status={cur.login.billing === 'api-key' ? 'warning' : cur.login.billing === 'subscription' ? 'success' : undefined}>{cur.login.billing === 'api-key' ? 'API key' : cur.login.billing === 'subscription' ? 'Subscription' : 'Unknown'}</Chip> <span className="muted">{cur.login.summary}</span></>}
          {!cur?.login && cur && <span className="muted"> {cur.detail}</span>}
        </summary>
        <div className="col" style={{ gap: 'var(--s2)', paddingTop: 'var(--s2)' }}>
          {chips}
          {!cur && providers.length > 0 && <div className="small row" style={{ color: 'var(--warn)', gap: 'var(--s1)' }}><Icon name="alertTriangle" size={14} />Nothing is ready yet. Set one up in <a href="#/settings">AI settings</a>.</div>}
          {cur?.login?.howToSwitch && <span className="small muted">{cur.login.howToSwitch}</span>}
          <div className="row">
            {cur && cur.id !== 'scripted' && <Button size="sm" onClick={() => runTest(cur.id)} loading={res === 'busy'}>Test with one small real call</Button>}
            {res && res !== 'busy' && <span className="small" style={{ color: res.ok ? 'var(--good)' : 'var(--bad)' }}>{res.message}{res.ms ? ` (${res.ms} ms)` : ''}</span>}
            <a className="small" href="#/settings">AI settings</a>
          </div>
        </div>
      </details>
    )
  }
  return (
    <div className="askwith">
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap' }}>
        <span className="small muted" id="askwith-label" style={{ fontWeight: 600 }}>Ask with</span>
        <a className="small" href="#/settings">AI settings</a>
      </div>
      {chips}
      {cur && (
        <div className="col" style={{ gap: 'var(--s1)' }} aria-live="polite">
          {cur.login ? <LoginNote login={cur.login} /> : <span className="small muted">{cur.detail}</span>}
          {!compact && cur.id !== 'scripted' && (
            <div className="row">
              <Button size="sm" onClick={() => runTest(cur.id)} loading={res === 'busy'} icon="bolt">Test with one small real call</Button>
              {res && res !== 'busy' && <span className="small" style={{ color: res.ok ? 'var(--good)' : 'var(--bad)' }}>{res.message}{res.ms ? ` (${res.ms} ms)` : ''}</span>}
            </div>
          )}
        </div>
      )}
      {!cur && providers.length > 0 && <div className="small row" style={{ color: 'var(--warn)', gap: 'var(--s1)' }}><Icon name="alertTriangle" size={14} />Nothing is ready yet. Set one up in <a href="#/settings">AI settings</a>.</div>}
    </div>
  )
}
