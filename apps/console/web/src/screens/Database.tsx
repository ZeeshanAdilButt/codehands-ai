import { useState } from 'react'
import { DEL, POST, PUT, useGet } from '../api'
import { Button, ErrorBox, Fact, Facts, Field, Input, Loading, Notice, PageHeader, StatusText, confirmDialog, toast } from '../ui'

interface View {
  inUse: { source: 'environment' | 'saved' | 'builtin'; address?: string; folder?: string }
  saved: { address: string } | null
  envSet: boolean
  restartNeeded: boolean
  desktop: boolean
  error?: string
}
interface Check {
  ok: boolean
  address: string
  message: string
  steps: { id: 'reach' | 'version' | 'rights' | 'rls'; ok: boolean; detail: string }[]
}

const STEP = { reach: 'Reachable', version: 'Version', rights: 'Rights', rls: 'Row security' }
const FROM = { environment: 'Set by DATABASE_URL in the environment.', saved: 'The one saved on this screen.', builtin: 'The built-in database, a folder on this machine.' }

function Result({ check }: { check: Check }) {
  return (
    <div className="col" role="status" style={{ gap: 6 }}>
      <StatusText tone={check.ok ? 'g' : 'b'}><b>{check.ok ? 'This database can be used.' : 'This database cannot be used.'}</b></StatusText>
      {check.address && <code style={{ overflowWrap: 'anywhere' }}>{check.address}</code>}
      {check.steps.map((s) => (
        <span key={s.id} className="small"><StatusText tone={s.ok ? 'g' : 'b'}>{STEP[s.id]}: {s.detail}</StatusText></span>
      ))}
    </div>
  )
}

export function Database() {
  const view = useGet<View>('/api/database')
  const [value, setValue] = useState('')
  const [busy, setBusy] = useState<'test' | 'save' | 'saved' | 'remove'>()
  const [check, setCheck] = useState<Check>()
  const [error, setError] = useState<string>()
  const d = view.data

  const act = async (what: NonNullable<typeof busy>, run: () => Promise<void>) => {
    setBusy(what)
    setError(undefined)
    setCheck(undefined)
    try {
      await run()
    } catch (e) {
      setError((e as Error).message)
    }
    setBusy(undefined)
  }
  const test = () => act('test', async () => setCheck(await POST<Check>('/api/database/test', { connectionString: value })))
  const testSaved = () => act('saved', async () => setCheck(await POST<Check>('/api/database/test', {})))
  const save = () => act('save', async () => {
    await PUT('/api/database', { connectionString: value })
    setValue('')
    view.reload()
    toast('Saved for the next start.')
  })
  const remove = async () => {
    const body = <p>The saved connection string is deleted from this machine. Nothing in that Postgres is touched. This takes effect at the next start.</p>
    if (!(await confirmDialog({ title: 'Remove the saved database?', body, confirmLabel: 'Remove', tone: 'danger' }))) return
    await act('remove', async () => {
      await DEL('/api/database')
      view.reload()
    })
  }

  return (
    <>
      <PageHeader title="Database" description={d ? (d.restartNeeded ? 'Another database is saved and waits for a restart.' : d.inUse.source === 'builtin' ? 'Everything is kept in the built-in database on this machine.' : 'Everything is kept in your own Postgres.') : undefined} />
      <ErrorBox error={view.error} onRetry={view.reload} />
      {!d ? <Loading what="the database settings" /> : (
        <>
          <ErrorBox error={d.error} />
          {d.envSet && <Notice tone="warn"><code>DATABASE_URL</code> is set in the environment, so it wins. A database saved on this screen is not used while it is set.</Notice>}
          {d.restartNeeded && (
            <Notice tone="warn">
              <b>Restart to switch.</b> {d.desktop ? 'Right click the Code Hands AI icon in the tray, choose Stop, then Start. Closing the window only hides it.' : 'Stop the console (Ctrl+C in its terminal) and start it again.'}
            </Notice>
          )}
          <Facts>
          <Fact title="In use now" hint={FROM[d.inUse.source]}>
            <code style={{ overflowWrap: 'anywhere' }}>{d.inUse.address ?? d.inUse.folder}</code>
          </Fact>
          {d.saved && (
            <Fact title="Saved for the next start" actions={<>
              <Button size="sm" loading={busy === 'saved'} disabled={!!busy} onClick={() => void testSaved()}>Test the saved database</Button>
              <Button size="sm" variant="quiet" loading={busy === 'remove'} disabled={!!busy} onClick={() => void remove()}>Remove the saved database</Button>
            </>}>
              <code style={{ overflowWrap: 'anywhere' }}>{d.saved.address}</code>
            </Fact>
          )}
          <Fact title="Use your own Postgres" hint="Postgres 14 or newer. An empty database, or one this app set up before.">
            <p><b>Switching does not move data.</b> An empty database starts fresh, with the demo workspace and a new owner account{d.desktop ? '. The app signs you in.' : ': its password is printed in the terminal and saved to first-login.txt in the data folder, replacing what was there. Keep your current password, you need it if you switch back.'} Client folders and uploaded files stay on this machine.</p>
            <form className="col" onSubmit={(e) => { e.preventDefault(); if (value.trim() && !busy) void save() }}>
              <Field label="Connection string" help="postgres://user:password@host:5432/database. Add ?sslmode=require for a server across a network. The user has to be able to create tables and roles. Kept encrypted on this machine and never sent back to the browser.">
                <Input type="password" autoComplete="off" spellCheck={false} disabled={!!busy} value={value} onChange={(e) => { setValue(e.target.value); setCheck(undefined); setError(undefined) }} placeholder="postgres://..." />
              </Field>
              <div className="row">
                <Button type="button" loading={busy === 'test'} disabled={!value.trim() || !!busy} onClick={() => void test()}>Test connection</Button>
                <Button type="submit" variant="primary" loading={busy === 'save'} disabled={!value.trim() || !!busy}>Save for next start</Button>
              </div>
            </form>
            <ErrorBox error={error} />
            {check && <Result check={check} />}
          </Fact>
          <Fact title="On the command line"><p>Commands such as <code>pnpm ops</code> do not read this setting. Give them <code>DATABASE_URL</code>.</p></Fact>
          </Facts>
        </>
      )}
    </>
  )
}
