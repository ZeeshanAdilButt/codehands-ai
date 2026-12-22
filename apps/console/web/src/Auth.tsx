import { useState, type FormEvent, type ReactNode } from 'react'
import { GET, POST } from './api'
import { Button, ErrorBox, Field as FormField, Input, Notice, Skeleton } from './ui'

const Logo = () => (
  <svg viewBox="0 0 32 32" aria-hidden="true" width="32" height="32"><rect width="32" height="32" rx="8" fill="var(--accent)" /><path d="M18 5L8 18h7l-1 9 10-13h-7z" fill="var(--accent-ink)" /></svg>
)

function Frame({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <main className="auth">
      <section className="card auth-card" aria-labelledby="auth-title">
        <div className="brand"><Logo />Code Hands AI</div>
        <div className="col" style={{ gap: 'var(--s1)' }}>
          <h1 id="auth-title">{title}</h1>
          {sub && <p className="muted">{sub}</p>}
        </div>
        {children}
      </section>
    </main>
  )
}

const Field = ({ label, help, children }: { label: string; help?: string; children: React.ReactElement<any> }) => <FormField label={label} help={help}>{children}</FormField>

/** Runs a form action, shows its error, keeps the button from being pressed twice. */
function useForm(action: () => Promise<void>) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(undefined)
    try {
      await action()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return { busy, error, submit }
}

export function SignIn({ onDone, needsSetup, setupTokenRequired }: { onDone: () => void; needsSetup: boolean; setupTokenRequired: boolean }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [token, setToken] = useState('')
  const f = useForm(async () => {
    if (needsSetup) await POST('/v1/auth/setup', { email, name, password, ...(setupTokenRequired ? { setupToken: token } : {}) })
    else await POST('/v1/auth/login', { email, password })
    onDone()
  })
  return (
    <Frame title={needsSetup ? 'Set up Code Hands AI' : 'Sign in'} sub={needsSetup ? 'Make the first account. It becomes the agency owner.' : 'Use the account you were given.'}>
      <form className="col" onSubmit={f.submit}>
        {needsSetup && <Field label="Your name"><input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></Field>}
        <Field label="Email"><input type="text" inputMode="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Field label="Password"><input type="password" autoComplete={needsSetup ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        {needsSetup && setupTokenRequired && <Field label="Setup token"><input type="password" value={token} onChange={(e) => setToken(e.target.value)} /></Field>}
        <ErrorBox error={f.error} />
        <Button type="submit" variant="primary" block loading={f.busy} disabled={!email || !password}>{needsSetup ? 'Create the account' : 'Sign in'}</Button>
        {!needsSetup && <a className="small" href="#/forgot">Forgot your password?</a>}
      </form>
    </Frame>
  )
}

/** Asks for a reset link. Without a mail server the agency owner reads the link from the outbox and sends it. */
export function Forgot() {
  const [email, setEmail] = useState('')
  const [sent, setSent] = useState<string>()
  const f = useForm(async () => {
    const r = await POST('/v1/auth/password-reset/request', { email })
    setSent(r.message)
  })
  return (
    <Frame title="Reset your password" sub="Give your email. You get a link to choose a new password.">
      {sent ? <Notice tone="good">{sent}</Notice> : (
        <form className="col" onSubmit={f.submit}>
          <Field label="Email"><input type="text" inputMode="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <ErrorBox error={f.error} />
          <Button type="submit" variant="primary" block loading={f.busy} disabled={!email}>{'Send the link'}</Button>
        </form>
      )}
      <a className="small" href="#/">Back to sign in</a>
    </Frame>
  )
}

/** The page behind the link in the reset email: /reset-password?token=... */
export function ResetPassword({ token, onDone }: { token: string; onDone: () => void }) {
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [done, setDone] = useState(false)
  const f = useForm(async () => {
    if (password !== again) throw new Error('The two passwords are not the same.')
    await POST('/v1/auth/password-reset/confirm', { token, password })
    setDone(true)
  })
  return (
    <Frame title="Choose a new password" sub="At least 12 characters. Everywhere you were signed in, you will have to sign in again.">
      {done ? (
        <>
          <Notice tone="good">Your password is changed.</Notice>
          <Button variant="primary" block onClick={onDone}>Go to sign in</Button>
        </>
      ) : (
        <form className="col" onSubmit={f.submit}>
          <Field label="New password"><input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
          <Field label="Again"><input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} /></Field>
          <ErrorBox error={f.error} />
          <Button type="submit" variant="primary" block loading={f.busy} disabled={!password}>{'Change the password'}</Button>
        </form>
      )}
    </Frame>
  )
}

/** The page behind the link in an invitation: /accept-invite?token=... */
export function AcceptInvite({ token, onDone }: { token: string; onDone: () => void }) {
  const [info, setInfo] = useState<any>()
  const [loadError, setLoadError] = useState<string>()
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const f = useForm(async () => {
    await POST(`/v1/auth/invitations/${encodeURIComponent(token)}/accept`, { name: name || undefined, password })
    onDone()
  })
  if (!info && !loadError) {
    GET(`/v1/auth/invitations/${encodeURIComponent(token)}`).then(setInfo).catch((e) => setLoadError((e as Error).message))
    return <Frame title="Your invitation"><div role="status" aria-busy="true"><span className="sr">Checking the link</span><Skeleton h={16} /></div></Frame>
  }
  if (loadError) return <Frame title="Your invitation"><Notice tone="bad">{loadError}</Notice><a className="small" href="#/">Go to sign in</a></Frame>
  return (
    <Frame title="Join Code Hands AI" sub={info.workspaceName ? `You were invited to ${info.workspaceName} as ${info.role.replace('-', ' ')}.` : `You were invited as ${info.role.replace('-', ' ')}.`}>
      <form className="col" onSubmit={f.submit}>
        <Field label="Email"><Input type="text" value={info.email} readOnly /></Field>
        {info.hasAccount ? <p className="muted small">This email already has an account. Enter its password to add the new access.</p> : <Field label="Your name"><input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></Field>}
        <Field label={info.hasAccount ? 'Your password' : 'Choose a password'}><input type="password" autoComplete={info.hasAccount ? 'current-password' : 'new-password'} value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        <ErrorBox error={f.error} />
        <Button type="submit" variant="primary" block loading={f.busy} disabled={!password}>{'Accept the invitation'}</Button>
      </form>
    </Frame>
  )
}
