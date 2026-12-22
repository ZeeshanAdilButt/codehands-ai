import { useState } from 'react'
import { DEL, GET, POST, useGet, when } from './api'
import { Button, Card, Chip, EmptyState, ErrorBox, Field, Input, Loading, Notice, PageHeader, Select, confirmDialog, toast } from './ui'

export const ROLE_LABEL: Record<string, string> = { 'agency-owner': 'Agency owner', 'agency-builder': 'Agency builder', 'client-admin': 'Client admin', 'client-staff': 'Client staff' }

/** Copies text; falls back to selecting it when the browser blocks the clipboard. */
export async function copyText(text: string, input?: HTMLInputElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    input?.select()
    return false
  }
}

function LinkBox({ link, emailed, email }: { link: string; emailed: boolean; email: string }) {
  const [el, setEl] = useState<HTMLInputElement | null>(null)
  const copy = async () => toast((await copyText(link, el)) ? 'Link copied.' : 'Select the link and copy it with Ctrl+C.')
  return (
    <Notice tone={emailed ? 'good' : 'warn'}>
      <div className="col">
        {emailed ? <span>The invitation was emailed to <b>{email}</b>. The link is also here in case it lands in spam.</span> : <span>No mail server is set up, so nothing was emailed. Send this link to <b>{email}</b> yourself. It works once and for 7 days.</span>}
        <div className="row"><input ref={setEl} readOnly value={link} aria-label="Invitation link" onFocus={(e) => e.currentTarget.select()} style={{ flex: '1 1 260px', width: 'auto' }} /><Button icon="copy" onClick={copy}>Copy the link</Button></div>
      </div>
    </Notice>
  )
}

/**
 * People of one workspace: who has access, who was invited, and an invitation form. The agency owner may invite any role;
 * a client admin may invite client admins and client staff into their own workspace only (the server enforces both).
 */
export function People({ workspace, mine }: { workspace: string; mine: 'agency-owner' | 'client-admin' }) {
  const members = useGet<any[]>('/v1/members')
  const invites = useGet<any[]>('/v1/invitations')
  const status = useGet<any>('/v1/auth/status')
  const outbox = useGet<any[]>(mine === 'agency-owner' ? '/v1/outbox' : null)
  const roles = mine === 'agency-owner' ? ['client-admin', 'client-staff', 'agency-builder', 'agency-owner'] : ['client-admin', 'client-staff']
  const [email, setEmail] = useState('')
  const [role, setRole] = useState(roles[1])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [made, setMade] = useState<{ link: string; emailed: boolean; email: string }>()
  const agencyRole = role.startsWith('agency-')
  const [touched, setTouched] = useState(false)
  const emailOk = /^[^s@]+@[^s@]+.[^s@]+$/.test(email.trim())

  const invite = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const r = await POST('/v1/invitations', { email: email.trim(), role, ...(agencyRole ? {} : { workspace }) })
      setMade({ link: r.link, emailed: r.emailed, email: email.trim() })
      setEmail('')
      invites.reload()
      outbox.reload()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const revoke = async (i: any) => {
    if (!(await confirmDialog({ title: `Revoke the invitation to ${i.email}?`, body: <p>The link stops working at once. You can invite {i.email} again later.</p>, confirmLabel: 'Revoke it', tone: 'danger' }))) return
    try {
      await DEL(`/v1/invitations/${i.id}`)
      toast('Invitation revoked.')
      invites.reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  // a link held back because no mail was sent: only the owner can read these
  const heldLink = (i: any) => outbox.data?.find((m) => m.kind === 'invitation' && m.to === i.email && m.link)?.link as string | undefined
  const copyHeld = async (link: string) => toast((await copyText(link)) ? 'Link copied.' : 'Your browser blocked copying. Use Send a new link instead.', false)

  const here = (members.data ?? []).filter((m) => m.tenantId === workspace)
  const agency = (members.data ?? []).filter((m) => !m.tenantId)
  const pending = (invites.data ?? []).filter((i) => !i.tenantId || i.tenantId === workspace)
  const row = (m: any) => (
    <div key={m.membershipId} className="list-item">
      <span className="col" style={{ gap: 0 }}><b>{m.name || m.email}</b><span className="small muted">{m.email}{m.lastLoginAt ? ` · last signed in ${when(m.lastLoginAt)}` : ' · never signed in'}</span></span>
      <span className="row"><Chip>{ROLE_LABEL[m.role] ?? m.role}</Chip>{m.status !== 'active' && <Chip status="warning">{m.status}</Chip>}</span>
    </div>
  )
  const emailError = touched && email.trim() && !emailOk ? 'That does not look like an email address. Check for a missing @ or dot.' : undefined

  return (
    <>
      <PageHeader title="People" description={mine === 'agency-owner' ? 'Who can sign in to this workspace, and the agency team. Invite by email, with a role.' : 'Who can sign in to your workspace. Invite your colleagues, with a role.'} />
      <Card title="Invite someone" description="They get a link to choose a password. It works once and for 7 days.">
        <form className="col" noValidate onSubmit={(e) => { e.preventDefault(); setTouched(true); if (emailOk) void invite() }}>
          <div className="form-grid">
            <Field label="Email" help="Where the invitation goes." error={emailError}><Input type="text" inputMode="email" autoComplete="off" value={email} onBlur={() => setTouched(true)} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" /></Field>
            <Field label="Role"><Select value={role} onChange={(e) => setRole(e.target.value)}>{roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</Select></Field>
          </div>
          <span className="small muted">
            {role === 'client-admin' && 'Sees the client view, answers reviews, replays runs, and invites their own colleagues.'}
            {role === 'client-staff' && 'Sees the client view, answers the review queue and starts runs.'}
            {role === 'agency-builder' && 'Builds and runs everything in every workspace. Cannot put anything live or manage people.'}
            {role === 'agency-owner' && 'Everything, in every workspace, including people and going live.'}
            {!agencyRole ? ` Access is to ${workspace} only.` : ''}
          </span>
          {status.data && !status.data.mailConfigured && <span className="small muted">No mail server is set up on this installation, so an invitation is not emailed. You get the link to send yourself.</span>}
          <ErrorBox error={error} />
          <div className="row"><Button type="submit" variant="primary" icon="send" loading={busy} disabled={!email.trim()}>Create the invitation</Button></div>
        </form>
        {made && <LinkBox {...made} />}
      </Card>

      <Card title="Waiting to accept" flush>
        {!invites.data ? <Loading what="invitations" /> : pending.length === 0 ? <EmptyState icon="send" title="No pending invitations">An invitation stays here until it is accepted, revoked, or 7 days pass.</EmptyState> : (
          <div className="list">
            {pending.map((i) => {
              const link = heldLink(i)
              return (
                <div key={i.id} className="list-item">
                  <span className="col" style={{ gap: 0 }}><b>{i.email}</b><span className="small muted">{ROLE_LABEL[i.role] ?? i.role}{i.workspaceName ? ` in ${i.workspaceName}` : ''} · invited {when(i.createdAt)} by {i.invitedBy ?? 'someone'} · expires {when(i.expiresAt)}</span></span>
                  <span className="row">
                    {link && <Button size="sm" icon="copy" onClick={() => copyHeld(link)}>Copy link</Button>}
                    <Button size="sm" variant="danger" onClick={() => revoke(i)}>Revoke</Button>
                  </span>
                </div>
              )
            })}
          </div>
        )}
        {mine === 'client-admin' && pending.length > 0 && <p className="small muted" style={{ padding: '0 var(--s4) var(--s4)' }}>The link was shown when you invited. If it was lost, revoke the invitation and make a new one.</p>}
      </Card>

      <Card title="Has access" flush>
        {!members.data ? <Loading what="people" /> : here.length === 0 ? <EmptyState icon="users" title="Nobody yet">Invite the first person above.</EmptyState> : <div className="list">{here.map(row)}</div>}
      </Card>
      {mine === 'agency-owner' && agency.length > 0 && (
        <Card title="Agency team" description="They see every client workspace." flush>
          <div className="list">{agency.map(row)}</div>
        </Card>
      )}
    </>
  )
}

