import { useState } from 'react'
import { POST } from './api'
import { Button, Dialog, ErrorBox, Field, Input, Notice, toast } from './ui'

/** Change the password of the person signed in. The server ends every other sign-in of theirs. */
export function ChangePassword({ onClose, onDone, first }: { onClose: () => void; onDone: () => void; first?: boolean }) {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [tried, setTried] = useState(false)
  const short = next.length > 0 && next.length < 12
  const differ = again.length > 0 && next !== again
  const save = async () => {
    setError(undefined)
    setTried(true)
    if (next.length < 12 || next !== again) return
    setBusy(true)
    try {
      await POST('/v1/auth/password', { current, next })
      toast('Password changed. Your other sign-ins were ended.')
      onDone()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog
      as="form" onSubmit={() => void save()} busy={busy} onClose={onClose} title={first ? 'Choose your own password' : 'Change your password'}
      description={first ? 'The password you signed in with was generated for you and saved in a file on this machine. Choose one only you know. The file is deleted when you do.' : undefined}
      footer={<><Button onClick={onClose} disabled={busy}>{first ? 'Later' : 'Cancel'}</Button><Button type="submit" variant="primary" loading={busy} disabled={!current || !next}>Change the password</Button></>}
    >
      <Field label={first ? 'The generated password' : 'Current password'} help="We ask so that nobody else can change it from an open window."><Input type="password" autoFocus autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></Field>
      <Field label="New password" help="At least 12 characters. Length matters more than symbols." error={short && (tried || next.length > 3) ? `${12 - next.length} more character${12 - next.length === 1 ? '' : 's'} needed.` : undefined}><Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field>
      <Field label="New password again" error={differ && (tried || again.length >= next.length) ? 'The two new passwords are not the same.' : undefined}><Input type="password" autoComplete="new-password" value={again} onChange={(e) => setAgain(e.target.value)} /></Field>
      <ErrorBox error={error} />
    </Dialog>
  )
}

/** The reminder at the top of the page while the generated first password is still in use. */
export function FirstPasswordBanner({ onChange }: { onChange: () => void }) {
  return (
    <Notice tone="warn" action={<Button size="sm" variant="primary" onClick={onChange}>Change the password</Button>}>
      You are signed in with the password that was generated at the first start. Change it now.
    </Notice>
  )
}
