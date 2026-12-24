import { useEffect, useRef, useState, type ReactNode } from 'react'
import { GET, POST } from './api'
import { PROVIDER_NAMES, oauthError, providerUrl, withoutOauthError } from './oauth-links'
import { confirmEnrol, errorCode, landing, linkStep, needsNewSignIn, secondStepOf, startEnrol, verifyStep, type SecondStep, type Secret, restartWords } from './two-factor'
import { RecoveryCodes, SetupForm, useForm } from './TwoFactorSetup'
import { Button, ErrorBox, LinkButton, Field as FormField, Input, Notice, Skeleton } from './ui'

const Logo = () => (
  <svg viewBox="0 0 32 32" aria-hidden="true" width="32" height="32"><rect width="32" height="32" rx="8" fill="var(--ink)" /><path d="M18 5L8 18h7l-1 9 10-13h-7z" fill="var(--bg)" /></svg>
)

/** What the ticks of a run line mean, shown once before a person meets them on the first screen. */
const LINE = 'ffffwffffffffbfffffffwffffffff'
function Frame({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <div className="auth">
      <main className="auth-form" aria-labelledby="auth-title">
        <div className="brand"><Logo />Code Hands AI</div>
        <div className="col auth-body">
          <div className="col" style={{ gap: 'var(--s1)' }}>
            <h1 id="auth-title">{title}</h1>
            {sub && <p className="muted">{sub}</p>}
          </div>
          {children}
        </div>
      </main>
      <aside className="auth-side">
        <p className="auth-says">The work runs by itself. It stops and asks when a person should decide.</p>
        <div className="auth-line" aria-hidden="true">{[...LINE].map((c, i) => <i key={i} data-s={c} />)}</div>
        <ul className="auth-key"><li><i data-s="f" />Went through</li><li><i data-s="w" />Waits for you</li><li><i data-s="b" />Failed, with the reason</li></ul>
      </aside>
    </div>
  )
}

const Field = ({ label, help, children }: { label: string; help?: string; children: React.ReactElement<any> }) => <FormField label={label} help={help}>{children}</FormField>

/** One button for each provider the server has set up. Nothing when it has none. */
function Providers({ names, invitation }: { names: string[]; invitation?: string }) {
  if (!names.length) return null
  return <div className="col" style={{ gap: 'var(--s2)' }}>{names.map((n) => <LinkButton key={n} block href={providerUrl(n, invitation)}>Continue with {PROVIDER_NAMES[n] ?? n}</LinkButton>)}</div>
}

const toSignIn = () => {
  history.replaceState(null, '', '/')
  dispatchEvent(new HashChangeEvent('hashchange'))
}

/**
 * The step after the password (or GitHub, Google, an invitation): a code, or setting two-step sign-in up first when the
 * installation asks for it. `onDone` runs once there is a session, and `onRestart` when this sign-in cannot be finished.
 */
export function TwoStep({ step, onDone, onRestart }: { step: SecondStep; onDone: () => void; onRestart: () => void }) {
  const [code, setCode] = useState('')
  const [secret, setSecret] = useState<Secret>()
  const [recovery, setRecovery] = useState<{ codes: string[]; redirect?: string }>()
  const [over, setOver] = useState<string>()
  const [loadError, setLoadError] = useState<string>()
  const asked = useRef(false)
  const stopped = (e: unknown) => {
    if (needsNewSignIn(e)) return setOver(restartWords(errorCode(e)))
    throw e
  }
  const arrive = (redirect?: string) => {
    const to = landing(redirect)
    if (to && !to.startsWith('/#')) return location.assign(to)
    // without a way back the person stays on the address they asked for; the code page itself is left
    if (to) history.replaceState(null, '', to)
    else if (location.hash.startsWith('#/two-step')) history.replaceState(null, '', '/')
    dispatchEvent(new HashChangeEvent('hashchange'))
    onDone()
  }
  const load = () => {
    setLoadError(undefined)
    startEnrol(POST, step).then(setSecret, (e) => {
      try {
        stopped(e)
      } catch (other) {
        setLoadError((other as Error).message)
      }
    })
  }
  useEffect(() => {
    // asked once: a second ask would replace the secret on the server with one this screen does not show
    if (step.mode === 'setup' && !asked.current) {
      asked.current = true
      load()
    }
  }, [])
  const verify = useForm(async () => {
    try {
      arrive((await verifyStep(POST, step, code)).redirect)
    } catch (e) {
      stopped(e)
    }
  })

  if (over)
    return (
      <Frame title="Sign in again">
        <Notice tone="warn">{over}</Notice>
        <Button variant="primary" block onClick={onRestart}>Back to sign in</Button>
      </Frame>
    )
  if (recovery) return <Frame title="Your recovery codes"><RecoveryCodes codes={recovery.codes} onSaved={() => arrive(recovery.redirect)} /></Frame>
  if (step.mode === 'setup')
    return (
      <Frame title="Set up two-step sign-in" sub="This installation asks for a code from your phone at every sign-in.">
        {loadError ? <ErrorBox error={loadError} onRetry={load} /> : !secret ? <div role="status" aria-busy="true"><span className="sr">Making your key</span><Skeleton h={200} /></div> : (
          <SetupForm secret={secret} action="Turn it on and sign in" confirm={async (typed) => {
            try {
              const r = await confirmEnrol(POST, step, typed)
              setRecovery({ codes: r.recoveryCodes, redirect: r.redirect })
            } catch (e) {
              stopped(e)
            }
          }} />
        )}
        <a className="small" href="#/" onClick={(e) => { e.preventDefault(); onRestart() }}>Back to sign in</a>
      </Frame>
    )
  return (
    <Frame title="Enter your code" sub="Two-step sign-in is on for this account.">
      <form className="col" onSubmit={verify.submit}>
        <Field label="Code from your authenticator app, or a recovery code"><input type="text" autoFocus autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
        <ErrorBox error={verify.error} />
        <Button type="submit" variant="primary" block loading={verify.busy} disabled={!code.trim()}>Sign in</Button>
      </form>
      <p className="muted small">Lost your phone and the recovery codes? Ask your agency to reset two-step sign-in.</p>
      <p className="muted small" style={{ overflowWrap: 'anywhere' }}>Are you the only owner? Whoever runs the server can reset it with <code>pnpm ops two-factor-reset --email you@agency.example</code> (see "A lost phone" in docs/accounts.md).</p>
      <a className="small" href="#/" onClick={(e) => { e.preventDefault(); onRestart() }}>Back to sign in</a>
    </Frame>
  )
}

/** The page a GitHub or Google sign-in lands on when a code is due: #/two-step. The server holds the sign-in in a cookie. */
export function TwoStepLink({ onDone }: { onDone: () => void }) {
  const [step, setStep] = useState<SecondStep>()
  const [error, setError] = useState<string>()
  const load = () => {
    setError(undefined)
    linkStep(GET).then(setStep, (e) => setError(needsNewSignIn(e) ? restartWords(errorCode(e)) : (e as Error).message))
  }
  useEffect(load, [])
  if (step) return <TwoStep step={step} onDone={onDone} onRestart={toSignIn} />
  return (
    <Frame title="Sign in">
      {error ? <><Notice tone="warn">{error}</Notice><Button variant="primary" block onClick={toSignIn}>Back to sign in</Button></> : <div role="status" aria-busy="true"><span className="sr">Loading</span><Skeleton h={16} /></div>}
    </Frame>
  )
}

export function SignIn({ onDone, needsSetup, setupTokenRequired, providers, guest }: { onDone: () => void; needsSetup: boolean; setupTokenRequired: boolean; providers: string[]; guest: boolean }) {
  // why a GitHub or Google sign-in failed, read once and then taken out of the address
  const [refused] = useState(() => oauthError(location.search))
  useEffect(() => {
    if (refused) history.replaceState(null, '', withoutOauthError(location.pathname, location.search, location.hash))
  }, [])
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [name, setName] = useState('')
  const [token, setToken] = useState('')
  const [step, setStep] = useState<SecondStep>()
  const f = useForm(async () => {
    const answer = needsSetup
      ? await POST('/v1/auth/setup', { email, name, password, ...(setupTokenRequired ? { setupToken: token } : {}) })
      : await POST('/v1/auth/login', { email, password })
    const next = secondStepOf(answer)
    if (next) setStep(next)
    else onDone()
  })
  const visit = useForm(async () => {
    await POST('/v1/auth/guest', {})
    onDone()
  })
  if (step) return <TwoStep step={step} onDone={onDone} onRestart={() => { setStep(undefined); setPassword('') }} />
  return (
    <Frame title={needsSetup ? 'Set up Code Hands AI' : 'Sign in'} sub={needsSetup ? 'Make the first account. It becomes the agency owner.' : 'Use the account you were given.'}>
      {refused && <Notice tone="bad">You were not signed in: {refused}.</Notice>}
      <form className="col" onSubmit={f.submit}>
        {needsSetup && <Field label="Your name"><input type="text" autoComplete="name" value={name} onChange={(e) => setName(e.target.value)} /></Field>}
        <Field label="Email"><input type="text" inputMode="email" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <Field label="Password"><input type="password" autoComplete={needsSetup ? 'new-password' : 'current-password'} value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
        {needsSetup && setupTokenRequired && <Field label="Setup token"><input type="password" value={token} onChange={(e) => setToken(e.target.value)} /></Field>}
        <ErrorBox error={f.error} />
        <Button type="submit" variant="primary" block loading={f.busy} disabled={!email || !password}>{needsSetup ? 'Create the account' : 'Sign in'}</Button>
        {!needsSetup && <a className="small" href="#/forgot">Forgot your password?</a>}
      </form>
      {!needsSetup && <Providers names={providers} />}
      {!needsSetup && guest && (
        <form className="col auth-guest" onSubmit={visit.submit}>
          <div className="col" style={{ gap: 0 }}><b>Only want to look around?</b><span className="small muted">No account needed. Everything you see is sample data.</span></div>
          <Button type="submit" block loading={visit.busy}>Continue as guest</Button>
          <ErrorBox error={visit.error} />
        </form>
      )}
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
export function AcceptInvite({ token, onDone, providers }: { token: string; onDone: () => void; providers: string[] }) {
  const [info, setInfo] = useState<any>()
  const [loadError, setLoadError] = useState<string>()
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [step, setStep] = useState<SecondStep>()
  const f = useForm(async () => {
    const next = secondStepOf(await POST(`/v1/auth/invitations/${encodeURIComponent(token)}/accept`, { name: name || undefined, password }))
    if (next) setStep(next)
    else onDone()
  })
  // the invitation is used up by now, so starting again is the sign-in page, not this link
  if (step) return <TwoStep step={step} onDone={onDone} onRestart={onDone} />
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
      <Providers names={providers} invitation={token} />
    </Frame>
  )
}
