/** "Sign-in and security": the signed-in person's two-step sign-in and the places they are signed in. */
import { useState } from 'react'
import { DEL, POST, useGet, when } from './api'
import { browserName, type Secret } from './two-factor'
import { RecoveryCodes, SetupForm, useForm } from './TwoFactorSetup'
import { Button, Chip, Dialog, ErrorBox, Field, Input, Notice, SkeletonLines, toast } from './ui'

interface Status { available: boolean; enabled: boolean; required: boolean; recoveryLeft: number }
interface Session { id: string; lastUsedAt: string; ip: string | null; userAgent: string | null; current: boolean }

export function SecurityDialog({ onClose }: { onClose: () => void }) {
  const status = useGet<Status>('/v1/auth/two-factor')
  const sessions = useGet<Session[]>('/v1/auth/sessions')
  const [secret, setSecret] = useState<Secret>()
  const [codes, setCodes] = useState<string[]>()
  // said after the codes are saved, so that it does not lie over them
  const [turnedOn, setTurnedOn] = useState(false)
  const saved = () => {
    if (turnedOn) toast('Two-step sign-in is on. Your other sign-ins were ended.')
    setTurnedOn(false)
    setCodes(undefined)
    status.reload()
    sessions.reload()
  }
  return (
    // the codes are shown once, so the dialog stays until the person says they are saved
    <Dialog title="Sign-in and security" busy={!!codes} onClose={() => !codes && onClose()}>
      {codes ? <RecoveryCodes codes={codes} onSaved={saved} /> : secret ? (
        <>
          <SetupForm secret={secret} confirm={async (code) => {
            const r = await POST<{ recoveryCodes: string[] }>('/v1/auth/two-factor/confirm', { code: code.trim() })
            setSecret(undefined)
            setCodes(r.recoveryCodes)
            setTurnedOn(true)
          }} />
          <Button block onClick={() => setSecret(undefined)}>Cancel</Button>
        </>
      ) : (
        <div className="col" style={{ gap: 'var(--s5)' }}>
          <section className="col">
            <h3>Two-step sign-in {status.data && <Chip status={status.data.enabled ? 'success' : 'warning'}>{status.data.enabled ? 'On' : 'Off'}</Chip>}</h3>
            {status.error ? <ErrorBox error={status.error} onRetry={status.reload} />
              : !status.data ? <SkeletonLines n={2} />
              : status.data.enabled ? <Enabled status={status.data} changed={status.reload} onCodes={setCodes} />
              : status.data.available ? <TurnOn onSecret={setSecret} />
              : <Notice tone="warn">This server cannot turn it on yet. Whoever runs the server has to set AP_ACCOUNT_KEY first.</Notice>}
          </section>
          <Sessions list={sessions} />
        </div>
      )}
    </Dialog>
  )
}

function TurnOn({ onSecret }: { onSecret: (s: Secret) => void }) {
  const [password, setPassword] = useState('')
  const f = useForm(async () => onSecret(await POST<Secret>('/v1/auth/two-factor/start', password ? { password } : {})))
  return (
    <form className="col" onSubmit={f.submit}>
      <p className="small">A code from an app on your phone is asked for at every sign-in, so a stolen password is not enough.</p>
      <Field label="Your current password" help="Leave it empty if you only sign in with GitHub or Google."><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <ErrorBox error={f.error} />
      <Button type="submit" variant="primary" loading={f.busy}>Turn on two-step sign-in</Button>
    </form>
  )
}

function Enabled({ status, changed, onCodes }: { status: Status; changed: () => void; onCodes: (codes: string[]) => void }) {
  const [code, setCode] = useState('')
  const [what, setWhat] = useState<'codes' | 'off'>()
  const f = useForm(async () => {
    if (what === 'codes') onCodes((await POST<{ recoveryCodes: string[] }>('/v1/auth/two-factor/recovery-codes', { code: code.trim() })).recoveryCodes)
    else {
      await POST('/v1/auth/two-factor/disable', { code: code.trim() })
      toast('Two-step sign-in is off.')
      changed()
    }
    setWhat(undefined)
    setCode('')
  })
  return (
    <>
      <p className="small">{status.recoveryLeft} recovery code{status.recoveryLeft === 1 ? '' : 's'} left.{status.required ? ' This installation requires two-step sign-in for your account, so it cannot be turned off.' : ''}</p>
      {what ? (
        <form className="col" onSubmit={f.submit}>
          <Field label="Code from your authenticator app, or a recovery code" help={what === 'codes' ? 'The old recovery codes stop working.' : 'Your account is then protected by the password alone.'}><Input type="text" autoFocus autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
          <ErrorBox error={f.error} />
          <div className="row">
            <Button type="submit" variant={what === 'off' ? 'danger' : 'primary'} loading={f.busy} disabled={!code.trim()}>{what === 'off' ? 'Turn it off' : 'Make new codes'}</Button>
            <Button onClick={() => { setWhat(undefined); setCode('') }}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="row">
          <Button size="sm" onClick={() => setWhat('codes')}>New recovery codes</Button>
          {!status.required && <Button size="sm" onClick={() => setWhat('off')}>Turn off</Button>}
        </div>
      )}
    </>
  )
}

function Sessions({ list }: { list: ReturnType<typeof useGet<Session[]>> }) {
  const [error, setError] = useState<string>()
  const end = async (run: () => Promise<unknown>, done: string) => {
    setError(undefined)
    try {
      await run()
      toast(done)
      list.reload()
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const others = list.data?.some((s) => !s.current)
  return (
    <section className="col">
      <h3>Where you are signed in</h3>
      {list.error ? <ErrorBox error={list.error} onRetry={list.reload} /> : !list.data ? <SkeletonLines n={2} /> : (
        <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
          {list.data.map((s) => (
            <div key={s.id} className="list-item">
              <span className="col" style={{ gap: 0 }}><b>{browserName(s.userAgent)}</b><span className="small muted">{s.ip ? `${s.ip}, ` : ''}last used {when(s.lastUsedAt)}</span></span>
              {s.current ? <Chip status="success">This one</Chip> : <Button size="sm" aria-label={`End the sign-in in ${browserName(s.userAgent)}`} onClick={() => void end(() => DEL(`/v1/auth/sessions/${encodeURIComponent(s.id)}`), 'That sign-in was ended.')}>End</Button>}
            </div>
          ))}
        </div>
      )}
      <ErrorBox error={error} />
      {others && <div className="row"><Button size="sm" onClick={() => void end(() => POST('/v1/auth/sessions/end-others'), 'Your other sign-ins were ended.')}>End all others</Button></div>}
    </section>
  )
}
