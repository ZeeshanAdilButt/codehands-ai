import { useCallback, useEffect, useState } from 'react'
import { GET, useHash, whenSignedOut } from './api'
import { AcceptInvite, Forgot, ResetPassword, SignIn } from './Auth'
import { Shell } from './Shell'
import { desktopShell } from './screens/Projects'
import { ConfirmHost, Skeleton, Toaster } from './ui'

interface Me {
  user: { id: string; email: string; name: string }
  memberships: { id: string; role: string; tenantId: string | null; workspace?: { id: string; name: string } }[]
  version?: string
}

/** Decides what to show: a sign-in page, an invitation or reset page, the agency console, or a client's own view. */
export function App() {
  const [me, setMe] = useState<Me | null | undefined>(undefined)
  const [auth, setAuth] = useState<{ needsSetup: boolean; setupTokenRequired: boolean }>({ needsSetup: false, setupTokenRequired: false })
  const hash = useHash()
  const path = typeof location !== 'undefined' ? location.pathname : '/'
  const token = new URLSearchParams(location.search).get('token') ?? ''

  const load = useCallback(async () => {
    try {
      const status = await GET('/v1/auth/status')
      setAuth({ needsSetup: status.needsSetup, setupTokenRequired: status.setupTokenRequired })
      setMe(status.signedIn ? await GET<Me>('/v1/auth/me') : null)
    } catch {
      setMe(null)
    }
  }, [])
  useEffect(() => {
    whenSignedOut(() => setMe(null))
    void load()
  }, [load])
  // inside the desktop app the shell signs the owner in by itself (no password page)
  useEffect(() => {
    const shell = desktopShell()
    if (me === null && shell?.signIn) void shell.signIn().then((ok) => { if (ok) void load() })
  }, [me, load])

  // the links in invitation and reset emails are plain paths on this server
  const leaveLink = () => {
    history.replaceState(null, '', '/')
    location.hash = '/'
    void load()
  }
  const overlays = <><Toaster /><ConfirmHost /></>
  if (path === '/accept-invite' && token) return <><AcceptInvite token={token} onDone={leaveLink} />{overlays}</>
  if (path === '/reset-password' && token) return <><ResetPassword token={token} onDone={leaveLink} />{overlays}</>
  if (me === undefined) return <div className="auth" role="status" aria-busy="true"><span className="sr">Loading</span><Skeleton w={220} h={16} /></div>
  if (me === null) return <>{hash.startsWith('/forgot') ? <Forgot /> : <SignIn onDone={() => void load()} {...auth} />}{overlays}</>
  return <Shell me={me} reloadMe={load} />
}
