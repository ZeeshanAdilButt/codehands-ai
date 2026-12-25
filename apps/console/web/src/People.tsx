import { useState } from 'react'
import { DEL, GET, POST, PUT, useGet, when } from './api'
import { emailOk } from './email'
import { heldReset, memberActions } from './member-actions'
import { Button, Card, Dialog, EmptyState, ErrorBox, Field, Icon, Input, Loading, Menu, Notice, PageHeader, Select, confirmDialog, toast, type MenuItem } from './ui'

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
  const onlyHere = /^https?:\/\/(localhost|127\.|\[::1\])/i.test(link)
  return (
    <Notice tone={emailed && !onlyHere ? 'good' : 'warn'}>
      <div className="col">
        {onlyHere && <span><b>This link only works on this computer.</b> Invite clients from the console on your server.</span>}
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
  const outbox = useGet<any[]>(mine === 'agency-owner' ? '/v1/outbox' : null, { every: 15000 })
  const me = useGet<{ user?: { id: string } }>('/v1/auth/me')
  const [reset, setReset] = useState<{ email: string; link: string }>()
  const roles = mine === 'agency-owner' ? ['client-admin', 'client-staff', 'agency-builder', 'agency-owner'] : ['client-admin', 'client-staff']
  const [email, setEmail] = useState('')
  const [role, setRole] = useState(roles[1])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [made, setMade] = useState<{ link: string; emailed: boolean; email: string }>()
  const agencyRole = role.startsWith('agency-')
  const [touched, setTouched] = useState(false)
  const [inviting, setInviting] = useState(false)
  const closeInvite = () => { setInviting(false); setMade(undefined); setError(undefined); setTouched(false); setEmail('') }
  const valid = emailOk(email)

  const invite = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const r = await POST('/v1/invitations', { email: email.trim(), role, ...(agencyRole ? {} : { workspace }) })
      setMade({ link: r.link, emailed: r.emailed, email: email.trim() })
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

  const act = async (call: () => Promise<unknown>, done: string) => {
    try {
      await call()
      toast(done)
    } catch (e) {
      toast((e as Error).message, true)
    }
    members.reload()
  }
  const changeRole = async (m: any, next: string) => {
    if (next === m.role || !(await confirmDialog({ title: `Change the role of ${m.email}?`, body: <p>From {ROLE_LABEL[m.role] ?? m.role} to {ROLE_LABEL[next] ?? next}. It applies from their next click.</p>, confirmLabel: 'Change the role' }))) return members.reload()
    await act(() => PUT(`/v1/members/${m.membershipId}`, { role: next }), 'Role changed.')
  }
  const remove = async (m: any) => {
    if (!(await confirmDialog({ title: `Remove the access of ${m.email}?`, body: <p>They can no longer see {m.tenantId ? workspace : 'the workspaces of this installation'}. To let them back in, invite them again.</p>, confirmLabel: 'Remove access', tone: 'danger' }))) return
    await act(() => DEL(`/v1/members/${m.membershipId}`), 'Access removed.')
  }
  const setStatus = async (m: any, what: 'disable' | 'enable') => {
    if (what === 'disable' && !(await confirmDialog({ title: `Disable ${m.email}?`, body: <p>They are signed out at once and cannot sign in to any workspace until you enable them again.</p>, confirmLabel: 'Disable the user', tone: 'danger' }))) return
    await act(() => POST(`/v1/users/${m.userId}/${what}`), what === 'disable' ? 'The user is disabled.' : 'The user can sign in again.')
  }
  const makeReset = async (m: any) => {
    try {
      const r = await POST<{ link: string }>(`/v1/users/${m.userId}/reset-link`)
      setReset({ email: m.email, link: r.link })
    } catch (e) {
      toast((e as Error).message, true)
    }
  }

  const here = (members.data ?? []).filter((m) => m.tenantId === workspace)
  const agency = (members.data ?? []).filter((m) => !m.tenantId)
  const pending = (invites.data ?? []).filter((i) => !i.tenantId || i.tenantId === workspace)
  const row = (m: any) => {
    const can = memberActions({ as: mine, userId: me.data?.user?.id }, m)
    const held = can.reset ? heldReset(outbox.data, m.email) : undefined
    const more: MenuItem[] = [
      ...(can.reset && !held ? [{ label: 'Make a password reset link', onSelect: () => void makeReset(m) }] : []),
      ...(can.status ? [{ label: can.status === 'disable' ? 'Disable sign-in' : 'Enable sign-in', onSelect: () => void setStatus(m, can.status!) }] : []),
      ...(can.remove ? [{ label: 'Remove access', danger: true, onSelect: () => void remove(m) }] : []),
    ]
    return (
      <li key={m.membershipId}>
        <div className="ql-row" data-off={m.status !== 'active' || undefined}>
          <span className="ql-what"><b>{m.name || m.email}</b>{m.name && m.name !== m.email && <span className="small muted">{m.email}</span>}{held && <span className="small cx-warn">Asked for a new password {when(held.createdAt)}. No mail was sent, so send them the link.</span>}</span>
          <span className="ql-num"><span>{m.status !== 'active' ? <b className="cx-warn">{m.status === 'disabled' ? 'Cannot sign in' : m.status}</b> : m.lastLoginAt ? `Signed in ${when(m.lastLoginAt)}` : <span className="muted">Never signed in</span>}</span></span>
          <span className="row">
            {held && <Button size="sm" onClick={() => setReset({ email: m.email, link: held.link! })}>Show the reset link</Button>}
            {can.roles.length ? <Select aria-label={`Role of ${m.email}`} value={m.role} onChange={(e) => void changeRole(m, e.target.value)} style={{ width: 'auto' }}>{can.roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</Select> : <span>{ROLE_LABEL[m.role] ?? m.role}</span>}
            {more.length > 0 && <Menu label={`More for ${m.email}`} align="end" triggerClass="btn sm quiet" trigger={<Icon name="more" size={16} />} items={more} />}
          </span>
        </div>
        {reset?.email === m.email && (
          <div className="ql-more"><div className="row">
            <input readOnly value={reset!.link} aria-label={`Reset link for ${m.email}`} onFocus={(e) => e.currentTarget.select()} style={{ flex: '1 1 240px', width: 'auto' }} />
            <Button size="sm" onClick={async () => toast((await copyText(reset!.link)) ? 'Link copied.' : 'Select the link and copy it with Ctrl+C.')}>Copy the link</Button>
            </div><span className="small muted">Send it to {m.email} yourself. It works once and for one hour.</span>
          </div>
        )}
      </li>
    )
  }
  const emailError = touched && email.trim() && !valid ? 'That does not look like an email address. Check for a missing @ or dot.' : undefined

  const says = !members.data || !invites.data ? undefined : `${here.length ? `${here.length === 1 ? 'One person' : `${here.length} people`} can sign in to this workspace.` : 'Only the agency team can sign in to this workspace.'}${pending.length ? ` ${pending.length === 1 ? 'One invitation waits' : `${pending.length} invitations wait`} to be accepted.` : ''}`
  const roleSays: Record<string, string> = {
    'client-admin': 'Sees the client view, answers reviews, replays runs and invites their own colleagues.',
    'client-staff': 'Sees the client view, answers reviews and starts runs.',
    'agency-builder': 'Builds and runs everything in every workspace. Cannot put anything live or manage people.',
    'agency-owner': 'Everything, in every workspace, including people and going live.',
  }
  return (
    <>
      <PageHeader title="People" description={says ?? null} actions={<Button variant="primary" onClick={() => setInviting(true)}>Invite someone</Button>} />
      {inviting && (made ? (
        <Dialog title="The invitation is ready" onClose={closeInvite} footer={<Button variant="primary" onClick={closeInvite}>Done</Button>}><LinkBox {...made} /></Dialog>
      ) : (
        <Dialog as="form" title="Invite someone" description="They get a link to choose a password. It works once and for 7 days." onClose={closeInvite} busy={busy} onSubmit={() => { setTouched(true); if (valid) void invite() }}
          footer={<><Button onClick={closeInvite} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!email.trim()}>Create the invitation</Button></>}>
          <Field label="Email" error={emailError}><Input type="text" inputMode="email" autoComplete="off" value={email} onBlur={() => setTouched(true)} onChange={(e) => setEmail(e.target.value)} placeholder="name@company.com" /></Field>
          <Field label="Role" help={`${roleSays[role]}${agencyRole ? '' : ' Only in this workspace.'}`}><Select value={role} onChange={(e) => setRole(e.target.value)}>{roles.map((r) => <option key={r} value={r}>{ROLE_LABEL[r]}</option>)}</Select></Field>
          {status.data && !status.data.mailConfigured && <p className="small muted">No mail server is set up, so nothing is emailed. You get the link to send yourself.</p>}
          <ErrorBox error={error} />
        </Dialog>
      ))}

      {pending.length > 0 && (
        <Card title="Waiting to accept" description={mine === 'client-admin' ? 'If a link was lost, revoke the invitation and make a new one.' : undefined} flush>
          <ul className="ql">
            {pending.map((i) => {
              const link = heldLink(i)
              return (
                <li key={i.id}><div className="ql-row">
                  <span className="ql-what"><b>{i.email}</b><span className="small muted">Invited {when(i.createdAt)} by {i.invitedBy ?? 'someone'} as {(ROLE_LABEL[i.role] ?? i.role).toLowerCase()}</span></span>
                  <span className="ql-num"><span>Works until {when(i.expiresAt)}</span></span>
                  <span className="row">
                    {link && <Button size="sm" onClick={() => copyHeld(link)}>Copy link</Button>}
                    <Button size="sm" variant="quiet" onClick={() => revoke(i)}>Revoke</Button>
                  </span>
                </div></li>
              )
            })}
          </ul>
        </Card>
      )}

      <Card title={mine === 'agency-owner' ? 'This workspace' : 'Your team'} flush>
        {!members.data ? <Loading what="people" /> : here.length === 0 ? <EmptyState title="Nobody from the client yet" action={<Button onClick={() => setInviting(true)}>Invite someone</Button>}>Whoever you invite sees the client view of this workspace and nothing else.</EmptyState> : <ul className="ql">{here.map(row)}</ul>}
      </Card>
      {mine === 'agency-owner' && agency.length > 0 && (
        <Card title="Agency team" description="They see every client workspace." flush><ul className="ql">{agency.map(row)}</ul></Card>
      )}
    </>
  )
}
