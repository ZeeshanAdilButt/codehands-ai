import { useContext, useEffect, useState } from 'react'
import { DEL, GET, POST, PUT, getTenant, useGet, Hosted } from '../api'
import { gmailArrived, startGmailConnect } from '../connect'
import { onThisComputerOnly, slackUrl, triggerWarnings, webhookCall } from '../starters'
import { copyText } from '../People'
import { toggleStarter } from '../StarterList'
import { desktopShell } from '../desktop-shell'
import { isPractice } from '../practice'
import { Section, plural } from '../operate-ui'
import { Button, Dialog, EmptyState, ErrorBox, Field, Icon, Input, Loading, Menu, Notice, PageHeader, Select, confirmDialog, toast, type MenuItem } from '../ui'
import { useWorkflowNames } from '../workflow-names'

const SAFE_NAME = /^[a-z][a-z0-9-]*$/
/** Picked in the list of systems, though it is saved somewhere else than a connection. */
const MCP = 'tool-server'
const STARTS: Record<string, string> = { email: 'When an email arrives', webhook: 'When another system calls', slack: 'When something happens in Slack' }

interface FieldSpec { key: string; label: string; placeholder?: string; required?: boolean; help?: string; options?: string[]; showIf?: { key: string; in: string[] } }
interface Spec { format: 'plain' | 'json'; fields: { key: string; label: string; help?: string }[] }
interface Kind { kind: string; label: string; group: string; summary: string; secret: string; secretSpec: Spec; secretBy?: { key: string; specs: Record<string, Spec> }; canWrite: boolean; fields: FieldSpec[]; testCall: string }

const specOf = (k: Kind, values: Record<string, string>): Spec | undefined => (k.secretBy ? k.secretBy.specs[values[k.secretBy.key] ?? ''] : k.secretSpec)

/** A password-style input for one secret part. It is cleared the moment it is sent and never filled from the server. */
function SecretInput({ label, help, value, disabled, onChange }: { label: string; help?: string; value: string; disabled?: boolean; onChange: (v: string) => void }) {
  return (
    <Field label={label} help={help}>
      <Input type="password" autoComplete="off" spellCheck={false} data-secret disabled={disabled} value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  )
}

/** What this installation can do, so the screen only offers that and says why not otherwise (GET /v1/features). */
interface Features { storeSecrets: boolean; gmail: { available: boolean; reason?: string }; slackEvents: { available: boolean; reason?: string } }

interface McpSource {
  id: string
  name: string
  kind: string | null
  transportType: 'stdio' | 'http'
  url: string | null
  allowTools: string[]
  secretRef: string | null
  enabled: boolean
}

export function Connectors({ canEdit }: { canEdit: boolean }) {
  const { nameOf, hrefOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
  const where = hosted ? 'on this server' : 'on this machine'
  const conns = useGet<any[]>('/v1/connections')
  const mcp = useGet<McpSource[]>('/v1/mcp-sources')
  const sources = useGet<{ name: string; kind: string; workflow: string; enabled: boolean }[]>('/v1/sources')
  const workflows = useGet<{ name: string; labels: Record<string, string> }[]>('/v1/workflows')
  const lib = useGet<{ connectors: Kind[]; documents: any[] }>('/v1/connector-library')
  const vault = useGet<any>(canEdit ? '/v1/vault' : null)
  const features = useGet<Features>(canEdit ? '/v1/features' : null)
  const cannotStore = features.data && !features.data.storeSecrets
  const slackOff = features.data && !features.data.slackEvents.available ? features.data.slackEvents.reason : undefined
  /** The form that is open: a system to connect, or something that starts runs. */
  const [adding, setAdding] = useState<'system' | 'starter'>()
  const [mcpName, setMcpName] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [mcpAllow, setMcpAllow] = useState('')
  const [mcpToken, setMcpToken] = useState('')
  const [mcpBusy, setMcpBusy] = useState(false)
  const [mcpErr, setMcpErr] = useState<string>()
  const [srcName, setSrcName] = useState('')
  const [srcKind, setSrcKind] = useState<'email' | 'slack' | 'webhook'>('email')
  const [srcWorkflow, setSrcWorkflow] = useState('')
  const [srcSecret, setSrcSecret] = useState('')
  const [srcBusy, setSrcBusy] = useState(false)
  const [srcErr, setSrcErr] = useState<string>()
  const [polling, setPolling] = useState(false)
  // a webhook's token is shown once, right after it is made
  const [token, setToken] = useState<{ source: string; token: string }>()
  // the reason a sign-in failed arrives in the address; it is shown once and then taken out, so a reload is clean
  const [oauthError] = useState(() => new URLSearchParams(window.location.search).get('oauth_error') || undefined)
  useEffect(() => {
    if (oauthError) history.replaceState(null, '', window.location.pathname + window.location.hash)
  }, [oauthError])
  const [gmailErr, setGmailErr] = useState<string>()
  const [gmailBusy, setGmailBusy] = useState(false)
  // desktop: Google opens in the person's own browser, so the app window waits and looks
  const [waiting, setWaiting] = useState(false)
  const [kind, setKind] = useState('')
  const [name, setName] = useState('')
  const [touched, setTouched] = useState(false)
  const [env, setEnv] = useState('live')
  const [values, setValues] = useState<Record<string, string>>({})
  const [secret, setSecret] = useState<Record<string, string>>({})
  const [envRef, setEnvRef] = useState('')
  const [readOnly, setReadOnly] = useState(true)
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState<string>()
  const [replacing, setReplacing] = useState<string>()
  const [newSecret, setNewSecret] = useState<Record<string, string>>({})
  const [results, setResults] = useState<Record<string, { ok: boolean; detail: string; ms?: number }>>({})
  const k = (lib.data?.connectors ?? []).find((x) => x.kind === kind)
  const spec = k ? specOf(k, values) : undefined
  const shown = (f: FieldSpec) => !f.showIf || f.showIf.in.includes(values[f.showIf.key] ?? '')
  const groups = [...new Set((lib.data?.connectors ?? []).map((x) => x.group))]
  const nameError = touched && name && !SAFE_NAME.test(name) ? 'Use lower case letters, digits and dashes, starting with a letter.' : undefined
  const missing = k ? k.fields.filter((f) => shown(f) && f.required && !(values[f.key] ?? '').trim()).map((f) => f.label) : []

  const save = async () => {
    setError(undefined)
    setTouched(true)
    if (!SAFE_NAME.test(name)) return
    if (missing.length) return setError(`Fill in: ${missing.join(', ')}.`)
    const typed = Object.values(secret).some((v) => v.trim())
    setBusy(true)
    try {
      const r = await PUT(`/v1/connections/${name}/setup`, { env, kind, values, readOnly: k?.canWrite ? readOnly : true, ...(typed ? { secret } : {}), ...(envRef.trim() ? { envRef: envRef.trim() } : {}) })
      toast(r.secretStored ? `Connection ${name} saved. The secret is stored encrypted ${where}.` : `Connection ${name} saved. It has no secret yet, so Test will say so.`)
      setAdding(undefined)
      setName('')
      setTouched(false)
      setValues({})
      setSecret({})
      setEnvRef('')
      conns.reload()
      vault.reload()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  const replace = async (c: any) => {
    try {
      await PUT(`/v1/connections/${c.name}/secret`, { env: c.env, secret: newSecret })
      toast('Secret replaced. The old one is gone.')
      setReplacing(undefined)
      setNewSecret({})
      conns.reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  const remove = async (path: string, title: string, body: string, reload: () => void) => {
    if (!(await confirmDialog({ title, body: <p>{body}</p>, confirmLabel: 'Remove', tone: 'danger' }))) return
    try {
      await DEL(path)
      setToken(undefined)
      toast('Removed.')
      reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  const forget = async (c: any) => {
    if (!(await confirmDialog({ title: `Remove the stored secret of ${c.name}?`, body: <p>The connection stays, but it cannot be used until you type a secret again. The secret is deleted from the encrypted file {where} and cannot be read back.</p>, confirmLabel: 'Remove the secret', tone: 'danger' }))) return
    try {
      await DEL(`/v1/connections/${c.name}/secret?env=${c.env}`)
      toast('Secret removed.')
      conns.reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  const test = async (c: any) => {
    const kk = lib.data?.connectors.find((x) => x.kind === c.kind)
    if (!(await confirmDialog({ title: `Test ${c.name}?`, body: <p>This makes one read-only call to the real system{kk ? <> (<b>{kk.testCall}</b>)</> : null}. Nothing is changed there.</p>, confirmLabel: 'Run the test' }))) return
    const key = `${c.name}/${c.env}`
    setTesting(key)
    try {
      setResults({ ...results, [key]: await POST(`/v1/connections/${c.name}/test`, { env: c.env }) })
    } catch (e) {
      setResults({ ...results, [key]: { ok: false, detail: (e as Error).message } })
    } finally {
      setTesting(undefined)
    }
  }

  const saveMcp = async () => {
    setMcpErr(undefined)
    const n = mcpName.trim().toLowerCase()
    const u = mcpUrl.trim()
    if (!SAFE_NAME.test(n)) return setMcpErr('Use lower case letters, digits and dashes in the name, starting with a letter.')
    if (!u) return setMcpErr('Enter the address of the server.')
    setMcpBusy(true)
    try {
      const allowTools = mcpAllow.split(',').map((s) => s.trim()).filter(Boolean)
      await PUT(`/v1/mcp-sources/${n}`, {
        transportType: 'http',
        url: u,
        allowTools,
        ...(mcpToken.trim() ? { token: mcpToken.trim() } : {}),
        enabled: true,
      })
      toast(`${n} is connected.`)
      setAdding(undefined)
      setMcpName('')
      setMcpUrl('')
      setMcpAllow('')
      setMcpToken('')
      mcp.reload()
    } catch (e) {
      setMcpErr((e as Error).message)
    } finally {
      setMcpBusy(false)
    }
  }
  const removeMcp = async (m: McpSource) => {
    if (!(await confirmDialog({ title: `Remove ${m.name}?`, body: <p>Workflows that use its tools (<code>mcp.{m.name}.*</code>) cannot call them any more.</p>, confirmLabel: 'Remove', tone: 'danger' }))) return
    try {
      await DEL(`/v1/mcp-sources/${m.name}`)
      toast(`${m.name} removed.`)
      mcp.reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  const emailMcp = (mcp.data ?? []).find((x) => x.name === 'email' && x.enabled)
  const live = new Set((workflows.data ?? []).filter((w) => w.labels.live).map((w) => w.name))
  const connectGmail = async () => {
    setGmailErr(undefined)
    setGmailBusy(true)
    try {
      await startGmailConnect(GET, (u) => window.location.assign(u))
      if (desktopShell()) setWaiting(true)
    } catch (e) {
      setGmailErr((e as Error).message)
    } finally {
      setGmailBusy(false)
    }
  }
  const had = !!emailMcp
  useEffect(() => {
    if (!waiting) return
    // a first connection is done when the source appears; a reconnect has no sign of its own, so it looks for 5 minutes
    const t = setInterval(mcp.reload, 3000)
    const end = setTimeout(() => setWaiting(false), 5 * 60_000)
    return () => {
      clearInterval(t)
      clearTimeout(end)
    }
  }, [waiting, mcp.reload])
  const [wasConnected, setWasConnected] = useState(false)
  useEffect(() => {
    if (waiting && !wasConnected && gmailArrived(mcp.data ?? [])) {
      setWaiting(false)
      toast('Gmail is connected.')
    }
  }, [waiting, wasConnected, mcp.data])
  const saveSource = async () => {
    setSrcErr(undefined)
    const n = srcName.trim().toLowerCase()
    const wf = srcWorkflow.trim()
    if (!SAFE_NAME.test(n)) return setSrcErr('Use lower case letters, digits and dashes in the name, starting with a letter.')
    if (!wf) return setSrcErr('Pick the workflow it starts.')
    setSrcBusy(true)
    try {
      await PUT(`/v1/sources/${n}`, {
        kind: srcKind,
        workflow: wf,
        settings: {},
        ...(srcKind === 'slack' && srcSecret.trim() ? { signingSecret: srcSecret.trim() } : {}),
      })
      toast(`${n} now starts ${nameOf(wf)}.`)
      setAdding(undefined)
      // a new webhook needs a token for its sender; saving an existing one keeps the token it has
      if (srcKind === 'webhook' && !(sources.data ?? []).some((x) => x.name === n && x.kind === 'webhook')) await newToken(n)
      setSrcName('')
      setSrcSecret('')
      sources.reload()
    } catch (e) {
      setSrcErr((e as Error).message)
    } finally {
      setSrcBusy(false)
    }
  }
  const newToken = async (source: string) => setToken({ source, token: (await POST<{ token: string }>(`/v1/sources/${source}/token`)).token })
  const replaceToken = async (source: string) => {
    if (!(await confirmDialog({ title: `Make a new token for ${source}?`, body: <p>The old token stops working at once. Whatever calls this webhook needs the new one.</p>, confirmLabel: 'Make a new token' }))) return
    await newToken(source).catch((e) => toast((e as Error).message, true))
  }
  const dropToken = async (source: string) => {
    if (!(await confirmDialog({ title: `Remove the token of ${source}?`, body: <p>Calls with it are refused from now on. The address itself stays.</p>, confirmLabel: 'Remove the token', tone: 'danger' }))) return
    try {
      await DEL(`/v1/sources/${source}/token`)
      setToken(undefined)
      toast('Token removed.')
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  const call = token && webhookCall(window.location.origin, getTenant(), token.source, token.token)
  const copy = async (text: string) => toast((await copyText(text)) ? 'Copied.' : 'Select the text and copy it with Ctrl+C.')
  const pollNow = async () => {
    setPolling(true)
    try {
      const r = await POST<{ polled: number; started: number; failed: number }>('/v1/ingress/poll', {})
      toast(`Checked ${plural(r.polled, 'mailbox', 'mailboxes')}: ${plural(r.started, 'run')} started${r.failed ? `, ${r.failed} failed` : ''}.`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setPolling(false)
    }
  }

  const list = [...(conns.data ?? [])].sort((a, b) => a.name.localeCompare(b.name))
  const others = (mcp.data ?? []).filter((m) => m.name !== 'email')
  const lacking = list.filter((c) => !isPractice(c.kind) && !c.secretSet).length
  const nSystems = list.length + others.length + (emailMcp ? 1 : 0)
  const says = conns.data && sources.data ? `${plural(nSystems, 'system')} connected${lacking ? `, ${lacking} without a secret` : ''}. ${sources.data.length ? `${plural(sources.data.length, 'way', 'ways')} to start a run.` : 'Nothing starts a run by itself yet.'}` : undefined
  const gmailOff = features.data && !features.data.gmail.available
  const close = () => { setAdding(undefined); setKind(''); setError(undefined); setMcpErr(undefined); setSrcErr(undefined); setSecret({}); setMcpToken(''); setSrcSecret('') }
  const pickKind = (x: string) => { setKind(x); setValues({}); setSecret({}); setError(undefined) }

  return (
    <>
      <PageHeader title="Connections" description={says ?? null} actions={canEdit && <Button variant="primary" onClick={() => setAdding('system')}>Connect a system</Button>} />
      {oauthError && <Notice tone="bad">{oauthError}</Notice>}
      {vault.data && !vault.data.ok && <Notice tone="bad">The secret store could not be opened: {vault.data.error}</Notice>}
      {!canEdit && <Notice>Only the agency sets up connections.</Notice>}

      <Section title="Systems" hint={canEdit ? `What workflows can read from and write to. A secret is stored encrypted ${where} and is never shown again.` : undefined}>
        {!conns.data ? <Loading what="connections" /> : (
          <div className="list cx">
            <div className="list-item">
              <span className="cx-what">
                <b>Gmail</b>
                <span className="small muted">{emailMcp ? 'Connected. Workflows can read this mailbox and send from it.' : gmailOff ? `Cannot be connected here. ${features.data!.gmail.reason}` : 'Not connected'}</span>
                <ErrorBox error={gmailErr} />
                {waiting && <Notice action={<Button size="sm" onClick={() => { setWaiting(false); mcp.reload() }}>I have finished</Button>}>Finish signing in with Google in your browser, then come back here.</Notice>}
              </span>
              {canEdit && (
                <span className="row">
                  {!gmailOff && <Button size="sm" loading={gmailBusy} onClick={() => { setWasConnected(had); void connectGmail() }}>{emailMcp ? 'Connect again' : 'Connect Gmail'}</Button>}
                  {emailMcp && <Menu label="More for Gmail" align="end" triggerClass="btn sm quiet" trigger={<Icon name="more" size={16} />} items={[{ label: 'Remove Gmail', danger: true, onSelect: () => void removeMcp(emailMcp) }]} />}
                </span>
              )}
            </div>
            {list.map((c: any) => {
              const key = `${c.name}/${c.env}`
              const r = results[key]
              const kk = lib.data?.connectors.find((x) => x.kind === c.kind)
              const spec2 = kk ? specOf(kk, { authType: c.settings?.auth?.type ?? '' }) : undefined
              const stored = typeof c.secretRef === 'string' && c.secretRef.startsWith('ws/')
              const practice = isPractice(c.kind)
              const more: MenuItem[] = [
                ...(!cannotStore && spec2 && c.secretSet ? [{ label: 'Replace the secret', onSelect: () => { setReplacing(key); setNewSecret({}) } }] : []),
                ...(!cannotStore && stored && c.secretSet ? [{ label: 'Remove the secret', danger: true, onSelect: () => void forget(c) }] : []),
                { label: `Remove ${c.name}`, danger: true, onSelect: () => void remove(`/v1/connections/${c.name}?env=${c.env}`, `Remove the connection ${c.name}?`, 'The connection and the secret typed for it are deleted. A workflow that names it cannot use it until it is saved again.', conns.reload) },
              ]
              return (
                <div key={key} className="list-item">
                  <span className="cx-what">
                    <b>{c.name}</b>
                    <span className="small muted">{practice ? 'Pretend system' : kk?.label ?? c.kind}, {c.env === 'live' ? 'for live runs' : c.env === 'staging' ? 'for drafts and tests' : `for ${c.env}`}, {c.readOnly ? 'read only' : 'workflows can change things in it'}</span>
                    {!practice && !c.secretSet && <span className="small cx-warn">{c.secretRef && !stored ? <>No secret yet: the environment variable <code>{c.secretRef}</code> is not set.</> : 'No secret yet, so workflows cannot use it.'}</span>}
                    {canEdit && replacing === key && spec2 && (
                      <form className="col cx-secret" onSubmit={(e) => { e.preventDefault(); void replace(c) }}>
                        {spec2.fields.map((f) => <SecretInput key={f.key} label={f.label} help={f.help} value={newSecret[f.key] ?? ''} onChange={(v) => setNewSecret({ ...newSecret, [f.key]: v })} />)}
                        <div className="row"><Button type="submit" size="sm" variant="primary" disabled={!Object.values(newSecret).some((v) => v.trim())}>Save the secret</Button><Button size="sm" onClick={() => { setReplacing(undefined); setNewSecret({}) }}>Cancel</Button></div>
                      </form>
                    )}
                    {r && <span className={`small ${r.ok ? '' : 'cx-bad'}`} role="status">{r.ok ? 'It works.' : 'The test failed.'} {r.detail}{r.ms !== undefined ? ` (${r.ms} ms)` : ''}</span>}
                  </span>
                  {canEdit && (
                    <span className="row">
                      {!cannotStore && replacing !== key && spec2 && !c.secretSet && <Button size="sm" onClick={() => { setReplacing(key); setNewSecret({}) }}>Add the secret</Button>}
                      <Button size="sm" loading={testing === key} onClick={() => test(c)} aria-label={`Test ${c.name}`}>Test</Button>
                      <Menu label={`More for ${c.name}`} align="end" triggerClass="btn sm quiet" trigger={<Icon name="more" size={16} />} items={more} />
                    </span>
                  )}
                </div>
              )
            })}
            {others.map((m) => (
              <div key={m.id} className="list-item">
                <span className="cx-what">
                  <b>{m.name}</b>
                  <span className="small muted">Tool server{m.enabled ? '' : ', off'}, {m.allowTools.length ? `can use ${m.allowTools.join(', ')}` : 'every tool it offers'}</span>
                  {m.url && <span className="small muted">{m.url}</span>}
                </span>
                {canEdit && <Menu label={`More for ${m.name}`} align="end" triggerClass="btn sm quiet" trigger={<Icon name="more" size={16} />} items={[{ label: `Remove ${m.name}`, danger: true, onSelect: () => void removeMcp(m) }]} />}
              </div>
            ))}
          </div>
        )}
        {list.some((c) => isPractice(c.kind)) && <p className="small muted">Pretend systems are for trying workflows: nothing outside is changed. To use the real system, connect it under the same name.</p>}
      </Section>

      <Section title="What starts a run" hint="Schedules have their own screen." actions={canEdit && <>
        {emailMcp && <Button size="sm" variant="quiet" loading={polling} onClick={() => void pollNow()}>Check the mailbox now</Button>}
        <Button size="sm" onClick={() => setAdding('starter')}>Add a starter</Button>
      </>}>
        {call && (
          <Notice tone="warn">
            <div className="col" style={{ gap: 'var(--s2)', minWidth: 0 }}>
              <b>Token for {token.source}. It is shown only now.</b>
              <span className="small">Give the sender the address and these two headers.</span>
              <code style={{ overflowWrap: 'anywhere' }}>{call.url}</code>
              {call.headers.map((h) => <code key={h} style={{ overflowWrap: 'anywhere' }}>{h}</code>)}
              {onThisComputerOnly(window.location.origin) && <span className="small">This address only works on this computer. To receive calls from outside, run the workflow on a server.</span>}
              <span className="row"><Button size="sm" onClick={() => void copy(token.token)}>Copy the token</Button><Button size="sm" onClick={() => void copy(call.curl)}>Copy a test command</Button><Button size="sm" onClick={() => setToken(undefined)}>Done</Button></span>
            </div>
          </Notice>
        )}
        {!sources.data ? <Loading what="starters" /> : sources.data.length === 0 ? <EmptyState title="Nothing starts a run by itself yet">A run can start when an email arrives, when another system calls, or on a schedule.</EmptyState> : (
          <div className="list cx">
            {sources.data.map((src) => (
              <div key={src.name} className="list-item">
                <span className="cx-what">
                  <span><b>{src.name}</b>{!src.enabled && <span className="cx-warn"> paused</span>}</span>
                  <span className="small muted">{STARTS[src.kind] ?? src.kind}, <a href={hrefOf(src.workflow)}>{nameOf(src.workflow)}</a> runs</span>
                  {src.kind === 'slack' && <span className="small muted">Address for Slack: <code>{slackUrl(window.location.origin, getTenant(), src.name)}</code></span>}
                  {src.kind === 'webhook' && <span className="small muted">Address for the sender: <code>{window.location.origin}/v1/ingress/{src.name}</code></span>}
                  {mcp.data && workflows.data && triggerWarnings(src, !!emailMcp, live).map((w) => <span key={w} className="small cx-warn">{w}</span>)}
                </span>
                {canEdit && (
                  <span className="row">
                    <Button size="sm" aria-label={`${src.enabled ? 'Pause' : 'Resume'} ${src.name}`} onClick={async () => { if (await toggleStarter({ key: src.name, name: src.name, on: src.enabled, type: 'trigger', trigger: src })) sources.reload() }}>{src.enabled ? 'Pause' : 'Resume'}</Button>
                    <Menu label={`More for ${src.name}`} align="end" triggerClass="btn sm quiet" trigger={<Icon name="more" size={16} />} items={[
                      ...(src.kind === 'webhook' ? [{ label: 'Make a new token', onSelect: () => void replaceToken(src.name) }, { label: 'Remove the token', danger: true, onSelect: () => void dropToken(src.name) }] : []),
                      { label: `Remove ${src.name}`, danger: true, onSelect: () => void remove(`/v1/sources/${src.name}`, `Remove ${src.name}?`, src.kind === 'email' ? 'It stops starting runs. When no other email starter or live workflow uses the Gmail sign-in, that is deleted too.' : 'It stops starting runs, and its token and signing secret are deleted.', () => { sources.reload(); mcp.reload() }) },
                    ]} />
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </Section>

      {lib.data && <p className="small muted">Files a workflow can read: {lib.data.documents.map((d: any) => d.label).join(', ')}. They arrive by email or upload. Scans and photos are read by the step agents/read-file with a Claude model.</p>}

      {adding === 'system' && !kind && (
        <Dialog size="lg" title="Connect a system" onClose={close}>
          {!lib.data ? <Loading what="the systems" /> : (
            <div className="col" style={{ gap: 'var(--s4)' }}>
              {groups.map((g) => (
                <div key={g} className="col" style={{ gap: 'var(--s2)' }}>
                  <h3 className="cx-group">{g}</h3>
                  <div className="cx-picks">
                    {lib.data!.connectors.filter((x) => x.group === g).map((x) => <button key={x.kind} type="button" className="pick" onClick={() => pickKind(x.kind)}><b>{x.label}</b><span className="small muted">{x.summary}</span></button>)}
                  </div>
                </div>
              ))}
              <div className="col" style={{ gap: 'var(--s2)' }}>
                <h3>Anything else</h3>
                <div className="cx-picks"><button type="button" className="pick" onClick={() => pickKind(MCP)}><b>Tool server (MCP)</b><span className="small muted">Tools that another product offers over HTTP, for example Slack.</span></button></div>
              </div>
            </div>
          )}
        </Dialog>
      )}
      {adding === 'system' && kind === MCP && (
        <Dialog as="form" title="Connect a tool server" description="Workflows call its tools by name. Saving under a name that exists replaces it." onClose={close} busy={mcpBusy} onSubmit={() => void saveMcp()}
          footer={<><Button onClick={() => pickKind('')} disabled={mcpBusy}>Choose another</Button><Button type="submit" variant="primary" loading={mcpBusy} disabled={!mcpName.trim() || !mcpUrl.trim()}>Connect it</Button></>}>
          <Field label="Name" help={<>A tool is then called <code>mcp.{mcpName.trim() || 'name'}.tool</code></>}><Input type="text" autoFocus value={mcpName} onChange={(e) => setMcpName(e.target.value.toLowerCase())} placeholder="slack" /></Field>
          <Field label="Address"><Input type="url" value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} placeholder="https://mcp.slack.com/mcp" /></Field>
          <Field label="Tools it may use" optional help="With a comma between them. Empty means every tool the server offers."><Input type="text" value={mcpAllow} onChange={(e) => setMcpAllow(e.target.value)} placeholder="slack_list_channels, slack_get_channel_history" /></Field>
          <SecretInput label="Token, if it needs one" disabled={cannotStore} help={cannotStore ? 'This server cannot store secrets. Set JIFFY_VAULT_KEY on the server.' : `Stored encrypted ${where}.`} value={mcpToken} onChange={setMcpToken} />
          <ErrorBox error={mcpErr} />
        </Dialog>
      )}
      {adding === 'system' && k && (
        <Dialog as="form" size="lg" title={`Connect ${k.label}`} description={k.summary} onClose={close} busy={busy} onSubmit={() => void save()}
          footer={<><Button onClick={() => pickKind('')} disabled={busy}>Choose another</Button><Button type="submit" variant="primary" loading={busy} disabled={!name}>Save the connection</Button></>}>
          <div className="form-grid">
            <Field label="Name" help="Workflows refer to the system by this name." error={nameError}><Input type="text" autoFocus value={name} onBlur={() => setTouched(true)} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="crm" /></Field>
            <Field label="Used for" help="Drafts and tests use their own connection, so they never touch the real system."><Select value={env} onChange={(e) => setEnv(e.target.value)}><option value="live">Live runs</option><option value="staging">Drafts and tests</option></Select></Field>
            {k.fields.filter(shown).map((f) => f.options ? (
              <Field key={f.key} label={f.label} optional={!f.required} help={f.help}><Select value={values[f.key] ?? ''} onChange={(e) => { setValues({ ...values, [f.key]: e.target.value }); setSecret({}) }}><option value="">Pick one</option>{f.options.map((o) => <option key={o}>{o}</option>)}</Select></Field>
            ) : (
              <Field key={f.key} label={f.label} optional={!f.required} help={f.help}><Input type="text" value={values[f.key] ?? ''} placeholder={f.placeholder} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} /></Field>
            ))}
          </div>
          <div className="col cx-secrets">
            <h3>Secret</h3>
            <p className="small muted">{cannotStore ? <>This server cannot store secrets. Set <code>JIFFY_VAULT_KEY</code> on the server, or name an environment variable below.</> : <>It holds {k.secret}. It is stored encrypted {where} and cannot be read back. You can add it later.</>}</p>
            {spec ? (
              <div className="form-grid">
                {spec.fields.map((f) => <SecretInput key={f.key} label={f.label} help={f.help} disabled={cannotStore} value={secret[f.key] ?? ''} onChange={(v) => setSecret({ ...secret, [f.key]: v })} />)}
              </div>
            ) : <p className="small muted">Pick the sign-in style above to see what to type.</p>}
            <details>
              <summary className="small muted">Use an environment variable instead</summary>
              <div style={{ marginTop: 'var(--s2)' }}><Field label="Name of the environment variable" help="For a server where the host sets the secret. The name starts with AP_CONNECTION_. A secret typed above is used first."><Input type="text" value={envRef} onChange={(e) => setEnvRef(e.target.value.toUpperCase())} placeholder="AP_CONNECTION_CRM_TOKEN" /></Field></div>
            </details>
          </div>
          {k.canWrite && <label className="check-row"><input type="checkbox" checked={!readOnly} onChange={(e) => setReadOnly(!e.target.checked)} /><span>Let workflows change things in this system<br /><span className="small muted">Leave this off unless a step has to write. Read only is safer.</span></span></label>}
          <ErrorBox error={error} />
        </Dialog>
      )}
      {adding === 'starter' && (
        <Dialog as="form" title="Add a starter" description="Saving under a name that exists changes that one." onClose={close} busy={srcBusy} onSubmit={() => void saveSource()}
          footer={<><Button onClick={close} disabled={srcBusy}>Cancel</Button><Button type="submit" variant="primary" loading={srcBusy} disabled={!srcName.trim() || !srcWorkflow.trim()}>Add the starter</Button></>}>
          <Field label="Start a run" help={slackOff ? `Slack is not available here. ${slackOff}` : undefined}>
            <Select autoFocus value={srcKind} onChange={(e) => setSrcKind(e.target.value as 'email' | 'slack' | 'webhook')}>
              <option value="email">{STARTS.email}</option>
              <option value="webhook">{STARTS.webhook}</option>
              <option value="slack" disabled={!!slackOff}>{STARTS.slack}{slackOff ? ', not available here' : ''}</option>
            </Select>
          </Field>
          <Field label="Of the workflow">
            <Select value={srcWorkflow} onChange={(e) => setSrcWorkflow(e.target.value)}>
              <option value="">Pick a workflow</option>
              {(workflows.data ?? []).map((w) => <option key={w.name} value={w.name}>{nameOf(w.name)}</option>)}
            </Select>
          </Field>
          <Field label="Name"><Input type="text" value={srcName} onChange={(e) => setSrcName(e.target.value.toLowerCase())} placeholder={srcKind === 'email' ? 'inbox' : srcKind === 'slack' ? 'slack-events' : 'web-orders'} /></Field>
          {srcKind === 'slack' && <SecretInput label="Slack signing secret" help={`Stored encrypted ${where}.`} value={srcSecret} onChange={setSrcSecret} />}
          <ErrorBox error={srcErr} />
        </Dialog>
      )}
    </>
  )
}
