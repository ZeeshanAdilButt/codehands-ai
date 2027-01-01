import { useState } from 'react'
import { DEL, POST, useGet, when } from '../api'
import { Button, ErrorBox, Fact, Facts, Field, Input, LinkButton, Loading, Notice, PageHeader, StatusText, confirmDialog, toast } from '../ui'

interface View {
  sandbox: boolean
  state: 'none' | 'active' | 'unchecked' | 'refused'
  computer: string
  offlineDays: number
  checkout?: string
  licence?: { displayKey: string; computer: string; activatedAt: string; checkedAt: string; expiresAt: string | null; activeUntil: string }
  error?: string
}

const STATE = {
  none: 'No licence on this computer.',
  active: 'The licence on this computer is active.',
  unchecked: 'The licence has to be checked again.',
  refused: 'Polar no longer accepts this licence.',
}

export function Licence() {
  const view = useGet<View>('/api/licence')
  const [key, setKey] = useState('')
  const [computer, setComputer] = useState<string>()
  const [busy, setBusy] = useState<'activate' | 'check' | 'remove'>()
  const [error, setError] = useState<string>()
  const d = view.data
  const l = d?.licence

  const act = async (what: NonNullable<typeof busy>, run: () => Promise<void>) => {
    setBusy(what)
    setError(undefined)
    try {
      await run()
    } catch (e) {
      setError((e as Error).message)
    }
    view.reload()
    setBusy(undefined)
  }
  const activate = () => act('activate', async () => {
    await POST('/api/licence', { key, computer: computer ?? d?.computer })
    setKey('')
    toast('The licence is active.')
  })
  const check = () => act('check', async () => {
    const now = await POST<View>('/api/licence/check')
    if (now.state === 'active') toast('Polar says that the licence is active.')
  })
  const remove = async () => {
    const body = <p>This computer no longer counts for the key, and the key is deleted from it. Keep the key: you need it to activate another computer. Your workflows and data stay.</p>
    if (!(await confirmDialog({ title: 'Remove the licence from this computer?', body, confirmLabel: 'Remove', tone: 'danger' }))) return
    await act('remove', async () => void (await DEL('/api/licence')))
  }

  return (
    <>
      <PageHeader title="Licence" description={d ? STATE[d.state] : null} />
      <ErrorBox error={view.error} onRetry={view.reload} />
      {!d ? <Loading what="the licence" /> : (
        <>
          {d.sandbox && <Notice tone="warn"><b>Test shop.</b> This app is connected to the sandbox of Polar. Keys from the real shop do not work here, and nothing costs money.</Notice>}
          {d.error && <ErrorBox error={d.error} />}
          {d.state === 'refused' && <Notice tone="bad">The key was cancelled or has run out, or this computer was taken off it. Remove it here to enter another one.</Notice>}
          {d.state === 'unchecked' && <Notice tone="warn">Polar has not confirmed the licence lately. Connect to the internet and press <b>Check now</b>.</Notice>}
          <ErrorBox error={error} />
          <Facts>
            {l ? (
              <Fact title="This computer" actions={<>
                <Button size="sm" loading={busy === 'check'} disabled={!!busy} onClick={() => void check()}>Check now</Button>
                <Button size="sm" variant="quiet" loading={busy === 'remove'} disabled={!!busy} onClick={() => void remove()}>Remove the licence</Button>
              </>}>
                <div className="col" style={{ gap: 6 }}>
                  <StatusText tone={d.state === 'active' ? 'g' : d.state === 'refused' ? 'b' : 'w'}><b>{STATE[d.state]}</b></StatusText>
                  <code style={{ overflowWrap: 'anywhere' }}>{l.displayKey}</code>
                  <span className="small muted">Activated as {l.computer} on {when(l.activatedAt)}.</span>
                  <span className="small muted">Last confirmed by Polar on {when(l.checkedAt)}.{d.state === 'active' ? ` Without internet it stays active until ${when(l.activeUntil)}.` : ''}</span>
                  {l.expiresAt && <span className="small muted">Runs out on {when(l.expiresAt)}.</span>}
                </div>
              </Fact>
            ) : d.error ? (
              <Fact title="This computer" actions={<Button size="sm" variant="quiet" loading={busy === 'remove'} disabled={!!busy} onClick={() => void remove()}>Remove the licence</Button>}>
                <p>The saved licence cannot be read.</p>
              </Fact>
            ) : (
              <Fact title="Enter your key" hint="It is in the email from Polar and on the order page.">
                <form className="col" onSubmit={(e) => { e.preventDefault(); if (key.trim() && !busy) void activate() }}>
                  <Field label="Licence key" help="Kept encrypted on this computer and sent only to Polar.">
                    <Input autoComplete="off" spellCheck={false} disabled={!!busy} value={key} onChange={(e) => { setKey(e.target.value); setError(undefined) }} />
                  </Field>
                  <Field label="Name of this computer" help="Polar keeps this name, so that you can tell your computers apart. Any name will do.">
                    <Input autoComplete="off" spellCheck={false} maxLength={100} disabled={!!busy} value={computer ?? d.computer} onChange={(e) => setComputer(e.target.value)} />
                  </Field>
                  <div className="row"><Button type="submit" variant="primary" loading={busy === 'activate'} disabled={!key.trim() || !!busy}>Activate</Button></div>
                </form>
              </Fact>
            )}
            <Fact title="What Pro adds" actions={!l && d.checkout ? <LinkButton size="sm" href={d.checkout}>Get a licence</LinkButton> : undefined}><p><b>Client report.</b> One page with your company name and the runs, results and decisions of a workspace, to send to a client or print. Make one on the <a href="#/cost">Cost</a> screen. Everything else in the app is free and stays free.</p></Fact>
            <Fact title="What is sent"><p>The app asks Polar about once a day whether the key is still good. It sends the key and the number Polar gave this computer, and nothing about your work. Without internet the licence stays active for {d.offlineDays} days.</p></Fact>
          </Facts>
        </>
      )}
    </>
  )
}
