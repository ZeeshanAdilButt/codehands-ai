import { useState } from 'react'
import { POST, PUT, useGet, when } from '../api'
import { eventWords } from '../account-events'
import { Button, Card, DataTable, ErrorBox, Fact, Facts, Field, PageHeader, Select, SkeletonLines, confirmDialog, toast, type Column } from '../ui'

type Required = 'off' | 'agency' | 'everyone'
interface Rule { required: Required; available: boolean }
interface User { id: string; email: string; name: string; status: string; twoFactor: boolean }
interface AccountEvent { at: string; actor: string; action: string; target: string | null; ip: string | null }

const WHO: Record<Required, string> = { off: 'Nobody has to', agency: 'Everyone in the agency', everyone: 'Everyone, client users too' }

/** The owner's view of sign-in safety for the whole installation: the rule, who has two-step sign-in on, and the log. */
export function Security() {
  const rule = useGet<Rule>('/v1/security/two-factor')
  const users = useGet<User[]>('/v1/users')
  const events = useGet<AccountEvent[]>('/v1/account-events?limit=100')
  const me = useGet<{ user?: { id: string } }>('/v1/auth/me')
  const reload = () => {
    users.reload()
    events.reload()
  }
  const emailOf = (id: string | null) => users.data?.find((u) => u.id === id)?.email
  const own = users.data?.find((u) => u.id === me.data?.user?.id)

  const reset = async (u: User) => {
    if (!(await confirmDialog({ title: `Reset two-step sign-in for ${u.email}?`, body: 'Their phone and recovery codes are forgotten and they are signed out everywhere. They sign in with the password and set it up again.', confirmLabel: 'Reset it', tone: 'danger' }))) return
    try {
      await POST(`/v1/users/${encodeURIComponent(u.id)}/two-factor/reset`)
      toast(`Two-step sign-in of ${u.email} was reset.`)
      reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }

  const people: Column<User>[] = [
    { key: 'email', header: 'Person', primary: true, sort: (u) => u.email, cell: (u) => <span style={{ overflowWrap: 'anywhere' }}>{u.email}{u.status === 'disabled' ? ' (disabled)' : ''}</span> },
    { key: 'two', header: 'Two-step sign-in', sort: (u) => (u.twoFactor ? 1 : 0), cell: (u) => u.twoFactor ? 'On' : <span className="muted">Off</span> },
  ]
  const log: Column<AccountEvent & { key: string }>[] = [
    { key: 'what', header: 'What', primary: true, cell: (e) => eventWords(e.action) },
    { key: 'who', header: 'Who', cell: (e) => <span style={{ overflowWrap: 'anywhere' }}>{emailOf(e.actor) ?? e.actor}</span> },
    { key: 'about', header: 'About', secondary: true, cell: (e) => <span style={{ overflowWrap: 'anywhere' }}>{e.target === e.actor ? '' : emailOf(e.target) ?? ''}</span> },
    { key: 'at', header: 'When', cell: (e) => when(e.at) },
    { key: 'ip', header: 'Address', cell: (e) => e.ip ?? '' },
  ]

  const on = users.data?.filter((u) => u.twoFactor).length
  const says = !users.data ? undefined : `${on === 0 ? 'Nobody uses' : on === users.data.length ? (on === 1 ? 'The one person here uses' : 'Everyone uses') : `${on} of ${users.data.length} people use`} two-step sign-in.`
  return (
    <>
      <PageHeader title="Security" description={says ?? null} />
      <Facts><Fact title="Two-step sign-in" hint="A code from the phone after the password. It covers every workspace.">
        {rule.error ? <ErrorBox error={rule.error} onRetry={rule.reload} /> : !rule.data ? <SkeletonLines n={2} />
          : <RuleForm key={rule.data.required} rule={rule.data} ownOn={own?.twoFactor} saved={() => { rule.reload(); reload() }} />}
      </Fact></Facts>
      <Card title="People" description="Reset it for someone who lost the phone and the recovery codes. Your own is in the account menu." flush>
        {users.error ? <ErrorBox error={users.error} onRetry={users.reload} /> : !users.data ? <div className="loading"><SkeletonLines n={3} /></div>
          : <DataTable caption="People and their two-step sign-in" columns={people} rows={users.data} rowKey={(u) => u.id} actions={(u) => (u.twoFactor && me.data && u.id !== me.data.user?.id ? <Button size="sm" onClick={() => void reset(u)}>Reset</Button> : null)} />}
      </Card>
      <Card title="Sign-in log" description="The last 100 events." flush>
        {events.error ? <ErrorBox error={events.error} onRetry={events.reload} /> : !events.data ? <div className="loading"><SkeletonLines n={3} /></div>
          : <DataTable caption="Sign-in log" columns={log} rows={events.data.map((e, i) => ({ ...e, key: String(i) }))} rowKey={(e) => e.key} empty={<div className="loading muted">Nothing yet.</div>} />}
      </Card>
    </>
  )
}

function RuleForm({ rule, ownOn, saved }: { rule: Rule; ownOn?: boolean; saved: () => void }) {
  const [required, setRequired] = useState<Required>(rule.required)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const stricter = required === 'everyone' || (required === 'agency' && rule.required === 'off')
  const save = async () => {
    setError(undefined)
    if (stricter && !(await confirmDialog({ title: 'Require two-step sign-in?', body: 'Everyone this covers who has not set it up is signed out now, and sets it up at the next sign-in. Whoever knows their password at that moment binds their own phone, which the sign-in log shows.', confirmLabel: 'Require it' }))) return
    setBusy(true)
    try {
      const r = await PUT<{ sessionsEnded: number }>('/v1/security/two-factor', { required })
      toast(r.sessionsEnded ? `Saved. ${r.sessionsEnded} sign-in${r.sessionsEnded === 1 ? ' was' : 's were'} ended.` : 'Saved.')
      saved()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="col">
      <Field label="Required for" help="A covered person cannot turn it off.">
        <Select value={required} onChange={(e) => setRequired(e.target.value as Required)}>
          {(Object.keys(WHO) as Required[]).map((k) => <option key={k} value={k} disabled={k !== 'off' && !rule.available}>{WHO[k]}</option>)}
        </Select>
      </Field>
      {!rule.available && <p className="small muted">This server cannot ask for codes yet. Whoever runs the server has to set AP_ACCOUNT_KEY first.</p>}
      {rule.available && ownOn === false && rule.required === 'off' && <p className="small muted">Turn it on for your own account first: Sign-in and security, in the account menu.</p>}
      <ErrorBox error={error} />
      <div className="row"><Button variant="primary" loading={busy} disabled={required === rule.required} onClick={() => void save()}>Save</Button></div>
    </div>
  )
}
