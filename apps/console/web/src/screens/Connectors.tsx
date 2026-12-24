import { useContext, useEffect, useState } from 'react'
import { DEL, GET, POST, PUT, getTenant, useGet, Hosted } from '../api'
import { gmailArrived, startGmailConnect } from '../connect'
import { onThisComputerOnly, slackUrl, triggerWarnings, webhookCall } from '../starters'
import { copyText } from '../People'
import { toggleStarter } from '../StarterList'
import { desktopShell } from '../desktop-shell'
import { isPractice } from '../practice'
import { Button, Card, Chip, EmptyState, ErrorBox, Field, Icon, Input, Loading, Notice, PageHeader, Select, StatusText, confirmDialog, toast } from '../ui'

const SAFE_NAME = /^[a-z][a-z0-9-]*$/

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
    if (!SAFE_NAME.test(n)) return setMcpErr('MCP source name must use lowercase letters, digits and dashes, starting with a letter.')
    if (!u) return setMcpErr('Enter the remote HTTP MCP URL.')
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
      toast(`MCP source ${n} saved.`)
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
    if (!(await confirmDialog({ title: `Remove MCP source ${m.name}?`, body: <p>Workflows using <code>mcp.{m.name}.*</code> will no longer be able to call it.</p>, confirmLabel: 'Remove', tone: 'danger' }))) return
    try {
      await DEL(`/v1/mcp-sources/${m.name}`)
      toast(`MCP source ${m.name} removed.`)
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
    if (!SAFE_NAME.test(n)) return setSrcErr('Trigger name must use lowercase letters, digits and dashes, starting with a letter.')
    if (!wf) return setSrcErr('Pick a workflow to trigger.')
    setSrcBusy(true)
    try {
      await PUT(`/v1/sources/${n}`, {
        kind: srcKind,
        workflow: wf,
        settings: {},
        ...(srcKind === 'slack' && srcSecret.trim() ? { signingSecret: srcSecret.trim() } : {}),
      })
      toast(`Inbound trigger ${n} saved for ${wf}.`)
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
    if (!(await confirmDialog({ title: `Remove the token of ${source}?`, body: <p>Calls with it are refused from now on. The trigger itself stays.</p>, confirmLabel: 'Remove the token', tone: 'danger' }))) return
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
      toast(`Polled ${r.polled} mailbox(es): ${r.started} run(s) started${r.failed ? `, ${r.failed} failed` : ''}.`)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setPolling(false)
    }
  }

  return (
    <>
      <PageHeader title="Connections" description={`The outside systems this workspace can talk to. A secret you type here is stored encrypted ${where} and is never shown again.`} />
      {oauthError && <Notice tone="bad">{oauthError}</Notice>}
      {vault.data && !vault.data.ok && <Notice tone="bad">The secret store could not be opened: {vault.data.error}</Notice>}
      <Card
        title="MCP Sources (Gmail & Remote HTTP MCP)"
        description={<>Connect Gmail via OAuth or add remote HTTP MCP servers (such as Slack HTTP MCP). Workflows call them as <code>mcp.&lt;name&gt;.&lt;tool&gt;</code> via <code>code/call-tool</code>.</>}
      >
        <div className="col" style={{ gap: 'var(--s3)' }}>
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 'var(--s2)' }}>
            <div className="row" style={{ alignItems: 'center', gap: 'var(--s2)' }}>
              <b>Gmail (OAuth)</b>
              <StatusText tone={emailMcp ? 'g' : 'w'}>{emailMcp ? 'Connected (mcp.email.*)' : 'Not connected'}</StatusText>
            </div>
            {canEdit && (
              <Button variant="primary" loading={gmailBusy} disabled={features.data && !features.data.gmail.available} onClick={() => { setWasConnected(had); void connectGmail() }}>
                {emailMcp ? 'Reconnect Gmail (OAuth)' : 'Connect Gmail (OAuth)'}
              </Button>
            )}
          </div>
          {canEdit && features.data && !features.data.gmail.available && <span className="small muted">Gmail cannot be connected here. {features.data.gmail.reason}</span>}
          <ErrorBox error={gmailErr} />
          {waiting && <Notice action={<Button size="sm" onClick={() => { setWaiting(false); mcp.reload() }}>I have finished</Button>}>Finish signing in with Google in your browser, then come back here.</Notice>}
          {mcp.data && mcp.data.length > 0 && (
            <div className="list">
              {mcp.data.map((m) => (
                <div key={m.id} className="list-item" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 'var(--s2)' }}>
                  <div className="col" style={{ gap: 2 }}>
                    <div className="row" style={{ gap: 'var(--s2)', alignItems: 'center' }}>
                      <b>{m.name}</b>
                      <Chip>{m.kind ?? m.transportType}</Chip>
                      {m.allowTools.length > 0 && <span className="small muted">tools: {m.allowTools.join(', ')}</span>}
                    </div>
                    {m.url && <span className="small muted">{m.url}</span>}
                  </div>
                  {canEdit && <Button size="sm" variant="danger" onClick={() => void removeMcp(m)}>Remove</Button>}
                </div>
              ))}
            </div>
          )}
          {canEdit && (
            <form className="col" onSubmit={(e) => { e.preventDefault(); void saveMcp() }} autoComplete="off" noValidate>
              <h3>Add or update HTTP MCP source (e.g. Slack)</h3>
              <div className="form-grid">
                <Field label="Source name" help="Tools become mcp.<name>.<tool>"><Input type="text" value={mcpName} onChange={(e) => setMcpName(e.target.value.toLowerCase())} placeholder="slack" /></Field>
                <Field label="HTTP MCP URL"><Input type="url" value={mcpUrl} onChange={(e) => setMcpUrl(e.target.value)} placeholder="https://mcp.slack.com/mcp" /></Field>
                <Field label="Allowed tools (comma-separated)" help="Leave blank to expose all tools from the server."><Input type="text" value={mcpAllow} onChange={(e) => setMcpAllow(e.target.value)} placeholder="slack_list_channels, slack_get_channel_history" /></Field>
                <SecretInput label="Bearer token (optional)" disabled={cannotStore} help={cannotStore ? 'This server cannot store secrets. Set JIFFY_VAULT_KEY on the server.' : 'Stored encrypted in Vault under mcp:<workspace>:<name>.'} value={mcpToken} onChange={setMcpToken} />
              </div>
              <ErrorBox error={mcpErr} />
              <div className="row"><Button type="submit" variant="primary" loading={mcpBusy} disabled={!mcpName.trim() || !mcpUrl.trim()}>Save MCP source</Button></div>
            </form>
          )}
        </div>
      </Card>
      <Card
        title="Inbound Triggers (Email, Slack and webhooks)"
        description="Start workflows automatically when new Gmail messages arrive, when the Slack Events API sends a signed event, or when another system calls a webhook."
      >
        <div className="col" style={{ gap: 'var(--s3)' }}>
          {sources.data && sources.data.length > 0 && (
            <div className="list">
              {sources.data.map((src) => (
                <div key={src.name} className="list-item" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 'var(--s2)' }}>
                  <div className="col" style={{ gap: 2 }}>
                    <div className="row" style={{ gap: 'var(--s2)', alignItems: 'center' }}>
                      <b>{src.name}</b>
                      <Chip>{src.kind}</Chip>
                      <Chip tone={src.enabled ? 'g' : 'w'}>{src.enabled ? 'On' : 'Paused'}</Chip>
                      <span className="small muted">→ workflow: <code>{src.workflow}</code></span>
                    </div>
                    {mcp.data && workflows.data && triggerWarnings(src, !!emailMcp, live).map((w) => <span key={w} className="small" style={{ color: 'var(--warn)' }}>{w}</span>)}
                    {src.kind === 'slack' && (
                      <span className="small muted" style={{ overflowWrap: 'anywhere' }}>Address for Slack: <code>{slackUrl(window.location.origin, getTenant(), src.name)}</code></span>
                    )}
                    {src.kind === 'webhook' && (
                      <span className="small muted" style={{ overflowWrap: 'anywhere' }}>Address for the sender: <code>{window.location.origin}/v1/ingress/{src.name}</code></span>
                    )}
                  </div>
                  {canEdit && (
                    <span className="row">
                      <Button size="sm" onClick={async () => { if (await toggleStarter({ key: src.name, name: src.name, on: src.enabled, type: 'trigger', trigger: src })) sources.reload() }}>{src.enabled ? 'Pause' : 'Resume'}</Button>
                      {src.kind === 'webhook' && <>
                      <Button size="sm" icon="key" onClick={() => void replaceToken(src.name)}>New token</Button>
                      <Button size="sm" variant="danger" onClick={() => void dropToken(src.name)}>Remove token</Button>
                      </>}
                      <Button size="sm" variant="danger" onClick={() => void remove(`/v1/sources/${src.name}`, `Remove the trigger ${src.name}?`, src.kind === 'email' ? 'It stops starting runs. When no other email trigger or live workflow uses the Gmail sign-in, that is deleted too.' : 'It stops starting runs, and its token and signing secret are deleted.', () => { sources.reload(); mcp.reload() })}>Remove</Button>
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          {call && (
            <Notice tone="warn">
              <div className="col" style={{ gap: 'var(--s2)', minWidth: 0 }}>
                <b>Token for {token.source}. It is shown only now.</b>
                <span className="small">Give the sender the address and these two headers.</span>
                <code style={{ overflowWrap: 'anywhere' }}>{call.url}</code>
                {call.headers.map((h) => <code key={h} style={{ overflowWrap: 'anywhere' }}>{h}</code>)}
                {onThisComputerOnly(window.location.origin) && <span className="small">This address only works on this computer. To receive calls from outside, run the workflow on a server.</span>}
                <span className="row"><Button size="sm" icon="copy" onClick={() => void copy(token.token)}>Copy the token</Button><Button size="sm" onClick={() => void copy(call.curl)}>Copy a test command</Button><Button size="sm" onClick={() => setToken(undefined)}>Done</Button></span>
              </div>
            </Notice>
          )}
          {canEdit && (
            <form className="col" onSubmit={(e) => { e.preventDefault(); void saveSource() }} autoComplete="off" noValidate>
              <h3>Add or update inbound trigger</h3>
              <div className="form-grid">
                <Field label="Trigger name"><Input type="text" value={srcName} onChange={(e) => setSrcName(e.target.value.toLowerCase())} placeholder={srcKind === 'email' ? 'inbox' : 'slack-events'} /></Field>
                <Field label="Kind">
                  <Select value={srcKind} onChange={(e) => setSrcKind(e.target.value as 'email' | 'slack' | 'webhook')}>
                    <option value="email">email (Gmail polling)</option>
                    <option value="webhook">webhook (another system calls)</option>
                    <option value="slack" disabled={!!slackOff}>slack (Events API webhook){slackOff ? ', not available here' : ''}</option>
                  </Select>
                </Field>
                <Field label="Target workflow">
                  <Select value={srcWorkflow} onChange={(e) => setSrcWorkflow(e.target.value)}>
                    <option value="">Pick a workflow</option>
                    {(workflows.data ?? []).map((w) => <option key={w.name} value={w.name}>{w.name}</option>)}
                  </Select>
                </Field>
                {srcKind === 'slack' && (
                  <SecretInput label="Slack Signing Secret" help="Stored encrypted in Vault under slack-signing:<workspace>:<name>." value={srcSecret} onChange={setSrcSecret} />
                )}
              </div>
              {slackOff && <span className="small muted">Slack triggers cannot be added here. {slackOff}</span>}
              <ErrorBox error={srcErr} />
              <div className="row" style={{ gap: 'var(--s2)' }}>
                <Button type="submit" variant="primary" loading={srcBusy} disabled={!srcName.trim() || !srcWorkflow.trim()}>Save inbound trigger</Button>
                <Button type="button" loading={polling} onClick={() => void pollNow()}>Poll Gmail now</Button>
              </div>
            </form>
          )}
        </div>
      </Card>
      <Card title="In this workspace" flush>
        {!conns.data ? <Loading what="connections" /> : conns.data.length === 0 ? <EmptyState icon="plug" title="No connections yet">A connection is how a workflow reaches an outside system, such as a mailbox or an ERP. {canEdit ? 'Connect your first system below.' : 'Your agency sets them up.'}</EmptyState> : (
          <div className="list">
            {conns.data.map((c: any) => {
              const key = `${c.name}/${c.env}`
              const r = results[key]
              const kk = lib.data?.connectors.find((x) => x.kind === c.kind)
              const spec2 = kk ? specOf(kk, { authType: c.settings?.auth?.type ?? '' }) : undefined
              const stored = typeof c.secretRef === 'string' && c.secretRef.startsWith('ws/')
              return (
                <div key={key} className="list-item" style={{ alignItems: 'flex-start' }}>
                  <span className="col" style={{ gap: 'var(--s2)', flex: '1 1 340px', minWidth: 0 }}>
                    <span className="row"><b>{c.name}</b><Chip>{c.kind}</Chip>{isPractice(c.kind) && <Chip status="warning">pretend system</Chip>}<Chip>{c.env === 'live' ? 'live runs' : c.env}</Chip><Chip status={c.readOnly ? undefined : 'warning'}>{c.readOnly ? 'read only' : 'can write'}</Chip></span>
                    {isPractice(c.kind) && <span className="small">A stand-in for trying workflows: no real order is placed and nothing outside is changed. To use your real system, save it under the name <b>{c.name}</b>{canEdit ? ' with the form below' : ''}.</span>}
                    {!isPractice(c.kind) && <span className="small">
                      {c.secretRef ? <><StatusText tone={c.secretSet ? 'g' : 'w'}>Secret {c.secretSet ? 'set' : 'not set'}</StatusText> <span className="muted">{stored ? `stored ${where}` : <>environment variable <code>{c.secretRef}</code></>}</span></> : <StatusText tone="w">Secret not set</StatusText>}
                    </span>}
                    {canEdit && replacing === key && spec2 && (
                      <form className="col" style={{ minWidth: 240, maxWidth: 420 }} onSubmit={(e) => { e.preventDefault(); void replace(c) }}>
                        {spec2.fields.map((f) => <SecretInput key={f.key} label={f.label} help={f.help} value={newSecret[f.key] ?? ''} onChange={(v) => setNewSecret({ ...newSecret, [f.key]: v })} />)}
                        <div className="row"><Button type="submit" size="sm" variant="primary" disabled={!Object.values(newSecret).some((v) => v.trim())}>Save the secret</Button><Button size="sm" onClick={() => { setReplacing(undefined); setNewSecret({}) }}>Cancel</Button></div>
                      </form>
                    )}
                    {r && <span className="small" role="status"><Chip status={r.ok ? 'success' : 'danger'}>{r.ok ? 'works' : 'failed'}</Chip> <span className="muted">{r.detail}{r.ms !== undefined ? ` (${r.ms} ms)` : ''}</span></span>}
                  </span>
                  {canEdit && (
                    <span className="row">
                      <Button size="sm" loading={testing === key} onClick={() => test(c)} icon="bolt">Test</Button>
                      {canEdit && !cannotStore && replacing !== key && spec2 && <Button size="sm" icon="key" onClick={() => { setReplacing(key); setNewSecret({}) }}>{c.secretSet ? 'Replace secret' : 'Set secret'}</Button>}
                      {canEdit && !cannotStore && stored && c.secretSet && <Button size="sm" variant="danger" onClick={() => forget(c)}>Remove secret</Button>}
                      <Button size="sm" variant="danger" onClick={() => void remove(`/v1/connections/${c.name}?env=${c.env}`, `Remove the connection ${c.name}?`, 'The connection and the secret typed for it are deleted. A workflow that names it cannot use it until it is saved again.', conns.reload)}>Remove</Button>
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </Card>

      {canEdit ? (
        <Card title="Connect a system" description="Pick what you want to reach. Secrets are optional now and can be added later.">
          {!lib.data ? <Loading what="the connector library" /> : (
            <>
              {groups.map((g) => (
                <div key={g} className="col" style={{ gap: 'var(--s2)' }}>
                  <span className="small muted" style={{ fontWeight: 600, textTransform: 'capitalize' }}>{g}</span>
                  <div className="cards">
                    {lib.data!.connectors.filter((x) => x.group === g).map((x) => (
                      <button key={x.kind} type="button" className={`pick ${kind === x.kind ? 'on' : ''}`} aria-pressed={kind === x.kind} onClick={() => { setKind(x.kind); setValues({}); setSecret({}); setError(undefined) }}>
                        <b>{x.label}</b><span className="small muted">{x.summary}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {k && (
                <form className="col" onSubmit={(e) => { e.preventDefault(); void save() }} autoComplete="off" noValidate>
                  <h3>{k.label}</h3>
                  <div className="form-grid">
                    <Field label="Name this connection" help="Workflows refer to the system by this name." error={nameError}><Input type="text" value={name} onBlur={() => setTouched(true)} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="crm" /></Field>
                    <Field label="Used for" help="Drafts and tests use staging, so they never touch the real system."><Select value={env} onChange={(e) => setEnv(e.target.value)}><option value="live">live runs</option><option value="staging">drafts and tests (staging)</option></Select></Field>
                    {k.fields.filter(shown).map((f) => f.options ? (
                      <Field key={f.key} label={`${f.label}${f.required ? ' (required)' : ''}`} help={f.help}><Select value={values[f.key] ?? ''} onChange={(e) => { setValues({ ...values, [f.key]: e.target.value }); setSecret({}) }}><option value="">Pick one</option>{f.options.map((o) => <option key={o}>{o}</option>)}</Select></Field>
                    ) : (
                      <Field key={f.key} label={`${f.label}${f.required ? ' (required)' : ''}`} help={f.help}><Input type="text" value={values[f.key] ?? ''} placeholder={f.placeholder} onChange={(e) => setValues({ ...values, [f.key]: e.target.value })} /></Field>
                    ))}
                  </div>
                  <h3>Secret</h3>
                  {spec ? (
                    <div className="form-grid">
                      {spec.fields.map((f) => <SecretInput key={f.key} label={f.label} help={f.help} disabled={cannotStore} value={secret[f.key] ?? ''} onChange={(v) => setSecret({ ...secret, [f.key]: v })} />)}
                    </div>
                  ) : <p className="muted small">Pick the sign-in style above to see what to type.</p>}
                  {cannotStore ? <p className="small muted"><Icon name="lock" size={13} /> This server cannot store secrets. Set <code>JIFFY_VAULT_KEY</code> on the server, or name an environment variable below.</p>
                    : <p className="small muted"><Icon name="lock" size={13} /> It holds {k.secret}. It is encrypted into a file {where} (<code>vault.enc.json</code>) and the page cannot read it back. You can leave it empty and add it later.</p>}
                  <details>
                    <summary className="small muted">Advanced: use an environment variable instead</summary>
                    <div style={{ marginTop: 'var(--s2)' }}><Field label="Name of the environment variable" help="For a server where the secret is set by the host. The name starts with AP_CONNECTION_. Typing a secret above takes priority."><Input type="text" value={envRef} onChange={(e) => setEnvRef(e.target.value.toUpperCase())} placeholder="AP_CONNECTION_CRM_TOKEN" /></Field></div>
                  </details>
                  {k.canWrite && <label className="check-row"><input type="checkbox" checked={!readOnly} onChange={(e) => setReadOnly(!e.target.checked)} /><span>Let workflows change things in this system<br /><span className="small muted">Leave this off unless a box has to write. Read only is the safer default.</span></span></label>}
                  <span className="small muted">Test on this kind: {k.testCall}.</span>
                  <ErrorBox error={error} />
                  <div className="row"><Button type="submit" variant="primary" loading={busy} disabled={!name || !kind}>Save the connection</Button></div>
                </form>
              )}
              <div className="small muted">Documents a workflow can take in: {lib.data.documents.map((d: any) => d.label).join(', ')}. They arrive by email or upload and are read into text first; scans need Docling.</div>
            </>
          )}
        </Card>
      ) : <Notice>Only the agency sets up connections.</Notice>}
      <Notice tone="warn">Test talks to the real system the connection points at, with one read-only call. Nothing in this console does that unless you press Test and confirm.</Notice>
    </>
  )
}
