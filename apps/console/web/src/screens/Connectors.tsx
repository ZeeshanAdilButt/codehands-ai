import { useState } from 'react'
import { DEL, POST, PUT, useGet } from '../api'
import { Button, Card, Chip, EmptyState, ErrorBox, Field, Icon, Input, Loading, Notice, PageHeader, Select, StatusText, confirmDialog, toast } from '../ui'

const SAFE_NAME = /^[a-z][a-z0-9-]*$/

interface FieldSpec { key: string; label: string; placeholder?: string; required?: boolean; help?: string; options?: string[]; showIf?: { key: string; in: string[] } }
interface Spec { format: 'plain' | 'json'; fields: { key: string; label: string; help?: string }[] }
interface Kind { kind: string; label: string; group: string; summary: string; secret: string; secretSpec: Spec; secretBy?: { key: string; specs: Record<string, Spec> }; canWrite: boolean; fields: FieldSpec[]; testCall: string }

const specOf = (k: Kind, values: Record<string, string>): Spec | undefined => (k.secretBy ? k.secretBy.specs[values[k.secretBy.key] ?? ''] : k.secretSpec)

/** A password-style input for one secret part. It is cleared the moment it is sent and never filled from the server. */
function SecretInput({ label, help, value, onChange }: { label: string; help?: string; value: string; onChange: (v: string) => void }) {
  return (
    <Field label={label} help={help}>
      <Input type="password" autoComplete="off" spellCheck={false} data-secret value={value} onChange={(e) => onChange(e.target.value)} />
    </Field>
  )
}

export function Connectors({ canEdit }: { canEdit: boolean }) {
  const conns = useGet<any[]>('/v1/connections')
  const lib = useGet<{ connectors: Kind[]; documents: any[] }>('/v1/connector-library')
  const vault = useGet<any>(canEdit ? '/api/vault' : null)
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
      const r = await PUT(`/api/connections/${name}`, { env, kind, values, readOnly: k?.canWrite ? readOnly : true, ...(typed ? { secret } : {}), ...(envRef.trim() ? { envRef: envRef.trim() } : {}) })
      toast(r.secretStored ? `Connection ${name} saved. The secret is stored encrypted on this machine.` : `Connection ${name} saved. It has no secret yet, so Test will say so.`)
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
      await PUT(`/api/connections/${c.name}/secret`, { env: c.env, secret: newSecret })
      toast('Secret replaced. The old one is gone.')
      setReplacing(undefined)
      setNewSecret({})
      conns.reload()
    } catch (e) {
      toast((e as Error).message, true)
    }
  }
  const forget = async (c: any) => {
    if (!(await confirmDialog({ title: `Remove the stored secret of ${c.name}?`, body: <p>The connection stays, but it cannot be used until you type a secret again. The secret is deleted from the encrypted file on this machine and cannot be read back.</p>, confirmLabel: 'Remove the secret', tone: 'danger' }))) return
    try {
      await DEL(`/api/connections/${c.name}/secret?env=${c.env}`)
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

  return (
    <>
      <PageHeader title="Connections" description="The outside systems this workspace can talk to. A secret you type here is stored encrypted on this machine, outside git, and is never shown again." />
      {vault.data && !vault.data.ok && <Notice tone="bad">The secret store could not be opened: {vault.data.error}</Notice>}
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
                    <span className="row"><b>{c.name}</b><Chip>{c.kind}</Chip><Chip>{c.env === 'live' ? 'live runs' : c.env}</Chip><Chip status={c.readOnly ? undefined : 'warning'}>{c.readOnly ? 'read only' : 'can write'}</Chip></span>
                    <span className="small">
                      {c.secretRef ? <><StatusText tone={c.secretSet ? 'g' : 'w'}>Secret {c.secretSet ? 'set' : 'not set'}</StatusText> <span className="muted">{stored ? 'stored on this machine' : <>environment variable <code>{c.secretRef}</code></>}</span></> : <StatusText tone="w">Secret not set</StatusText>}
                    </span>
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
                      {replacing !== key && spec2 && <Button size="sm" icon="key" onClick={() => { setReplacing(key); setNewSecret({}) }}>{c.secretSet ? 'Replace secret' : 'Set secret'}</Button>}
                      {stored && c.secretSet && <Button size="sm" variant="danger" onClick={() => forget(c)}>Remove secret</Button>}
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
                      {spec.fields.map((f) => <SecretInput key={f.key} label={f.label} help={f.help} value={secret[f.key] ?? ''} onChange={(v) => setSecret({ ...secret, [f.key]: v })} />)}
                    </div>
                  ) : <p className="muted small">Pick the sign-in style above to see what to type.</p>}
                  <p className="small muted"><Icon name="lock" size={13} /> It holds {k.secret}. It is encrypted into a file on this machine (<code>vault.enc.json</code>, outside git) and the page cannot read it back. You can leave it empty and add it later.</p>
                  <details>
                    <summary className="small muted">Advanced: use an environment variable instead</summary>
                    <div style={{ marginTop: 'var(--s2)' }}><Field label="Name of the environment variable" help="For a server where the secret is set by the host. Typing a secret above takes priority."><Input type="text" value={envRef} onChange={(e) => setEnvRef(e.target.value.toUpperCase())} placeholder="CRM_TOKEN" /></Field></div>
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
