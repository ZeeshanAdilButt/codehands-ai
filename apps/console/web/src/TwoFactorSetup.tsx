/** Binding an authenticator app and keeping the recovery codes. Used during sign-in and from the Sign-in and security dialog. */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { qrPath } from './qr'
import { codesText, groupKey, type Secret } from './two-factor'
import { Button, ErrorBox, Field, Notice, toast } from './ui'

/** Runs a form action, shows its error, keeps the button from being pressed twice. */
export function useForm(action: () => Promise<void>) {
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

/** Always black on white, in both themes: a scanner needs it that way. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => qrPath(text), [text])
  return (
    <svg viewBox={`0 0 ${size} ${size}`} width="200" height="200" role="img" aria-label="QR code for your authenticator app" shapeRendering="crispEdges" style={{ alignSelf: 'center', maxWidth: '100%', borderRadius: 'var(--r1)' }}>
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  )
}

/** Scan or type the key, then prove it with one code. */
export function SetupForm({ secret, confirm, action = 'Turn it on' }: { secret: Secret; confirm: (code: string) => Promise<void>; action?: string }) {
  const [code, setCode] = useState('')
  const f = useForm(() => confirm(code))
  return (
    <form className="col" onSubmit={f.submit}>
      <p className="small">1. Scan this with an authenticator app on your phone.</p>
      <QrCode text={secret.otpauthUri} />
      <p className="small">No camera? Type this key into the app instead:</p>
      <code className="mono" data-testid="totp-key" style={{ overflowWrap: 'anywhere', textAlign: 'center' }}>{groupKey(secret.secret)}</code>
      <p className="small">2. Type the 6-digit code the app now shows.</p>
      <Field label="Code from the app"><input type="text" autoFocus inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(e) => setCode(e.target.value)} /></Field>
      <ErrorBox error={f.error} />
      <Button type="submit" variant="primary" block loading={f.busy} disabled={!code.trim()}>{action}</Button>
    </form>
  )
}

/** The recovery codes, shown once. The only way on is to say they are saved. */
export function RecoveryCodes({ codes, onSaved }: { codes: string[]; onSaved: () => void }) {
  const copy = () => navigator.clipboard.writeText(codesText(codes)).then(() => toast('Copied.'), () => toast('Copying did not work. Select the codes and copy them, or download them.', true))
  const download = () => {
    const url = URL.createObjectURL(new Blob([codesText(codes)], { type: 'text/plain' }))
    const a = document.createElement('a')
    a.href = url
    a.download = 'codehands-recovery-codes.txt'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
  }
  // shown once and in place of a form, so focus goes here: a screen reader says that they appeared, and Escape and Tab keep working
  const here = useRef<HTMLDivElement>(null)
  useEffect(() => here.current?.focus(), [])
  return (
    <div className="col" ref={here} role="group" aria-label="Your recovery codes" tabIndex={-1}>
      <Notice tone="warn">Save these now. They are not shown again. Without your phone, one of them signs you in once.</Notice>
      <ul className="mono" data-testid="recovery-codes" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 'var(--s2)' }}>
        {codes.map((c) => <li key={c}>{c}</li>)}
      </ul>
      <div className="row"><Button size="sm" icon="copy" onClick={copy}>Copy</Button><Button size="sm" onClick={download}>Download</Button></div>
      <Button variant="primary" block onClick={onSaved}>I have saved them</Button>
    </div>
  )
}
