import { useCallback, useEffect, useState } from 'react'
import { GET, useHash, whenSignedOut } from './api'
import { AcceptInvite, Forgot, ResetPassword, SignIn, TwoStepLink } from './Auth'
import { authScreen } from './auth-screen'
import { desktopShell } from './desktop-shell'
import type { Shell } from './Shell'
import { Button, ConfirmHost, EmptyState, Skeleton, Toaster } from './ui'

interface Me {
  guest?: boolean
  user: { id: string; email: string; name: string }
  memberships: { id: string; role: string; tenantId: string | null; workspace?: { id: string; name: string } }[]
  version?: string
}

/** The console itself is a large file, so the sign-in page does not wait for it: it is fetched while the person signs in. */
let coming: Promise<typeof Shell> | undefined
const fetchShell = () =>
  (coming ??= import('./Shell').then((m) => m.Shell).catch((e) => {
    coming = undefined
    throw e
  }))

/** Decides what to show: a sign-in page, an invitation or reset page, the agency console, or a client's own view. */
export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined)
  const [auth, setAuth] = useState<{ needsSetup: boolean; setupTokenRequired: boolean; providers: string[]; guest: boolean }>({ needsSetup: false, setupTokenRequired: false, providers: [], guest: false })
  const [Console, setConsole] = useState<typeof Shell>()
  const [missing, setMissing] = useState(false)
  const hash = useHash()
  const [down, setDown] = useState(false)
  const path = typeof location !== 'undefined' ? location.pathname : '/'
  const token = new URLSearchParams(location.search).get('token') ?? ''

  const load = useCallback(async () => {
    try {
      const status = await GET('/v1/auth/status')
      setAuth({ needsSetup: status.needsSetup, setupTokenRequired: status.setupTokenRequired, providers: status.oauth ?? [], guest: status.guest === true })
      if (status.signedIn) void fetchShell().catch(() => undefined) // at the same time as the next call
      setMe(status.signedIn ? await GET<Me>('/v1/auth/me') : null)
      setDown(false)
    } catch (e) {
      if (authScreen(e) === 'signin') setMe(null)
      else setDown(true)
    }
  }, [])
  useEffect(() => {
    whenSignedOut(() => setMe(null))
    void load()
  }, [load])
  useEffect(() => {
    if (me === undefined) return
    setMissing(false)
    fetchShell().then((s) => setConsole(() => s), () => setMissing(true))
  }, [me])
  // inside the desktop app the shell signs the owner in by itself (no password page)
  useEffect(() => {
    const shell = desktopShell()
    if (me === null && shell?.signIn) void shell.signIn().then((ok) => { if (ok) void load() })
  }, [me, load])

  // signed in already: the address of the code page is not a screen of the console
  useEffect(() => {
    if (me && hash.startsWith('/two-step')) location.hash = '/'
  }, [me, hash])

  // the links in invitation and reset emails are plain paths on this server
  const leaveLink = () => {
    history.replaceState(null, '', '/')
    location.hash = '/'
    void load()
  }
  const overlays = <><Toaster /><ConfirmHost /></>
  if (path === '/accept-invite' && token) return <><AcceptInvite token={token} onDone={leaveLink} providers={auth.providers} />{overlays}</>
  if (path === '/reset-password' && token) return <><ResetPassword token={token} onDone={leaveLink} />{overlays}</>
  // only while nothing is shown yet: a signed-in screen stays up and its own loads say what failed
  if (down && !me) return <div className="auth"><EmptyState icon="alertTriangle" title="Code Hands AI is not answering" action={<Button variant="primary" onClick={() => { setDown(false); void load() }}>Try again</Button>}>Check that the server is running, then try again.</EmptyState></div>
  if (me === undefined) return <div className="auth" role="status" aria-busy="true"><span className="sr">Loading</span><Skeleton w={220} h={16} /></div>
  if (me === null) return <>{hash.startsWith('/two-step') ? <TwoStepLink onDone={() => void load()} /> : hash.startsWith('/forgot') ? <Forgot /> : <SignIn onDone={() => void load()} {...auth} />}{overlays}</>
  if (Console) return <Console me={me} reloadMe={load} />
  if (missing) return <div className="auth"><EmptyState icon="alertTriangle" title="The console did not load" action={<Button variant="primary" onClick={() => location.reload()}>Reload the page</Button>}>The connection may have dropped, or Code Hands AI was just updated.</EmptyState></div>
  return <div className="auth" role="status" aria-busy="true"><span className="sr">Loading</span><Skeleton w={220} h={16} /></div>
}
