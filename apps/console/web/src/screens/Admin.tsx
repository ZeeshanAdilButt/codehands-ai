import { useState } from 'react'
import { PUT, POST, useGet, when } from '../api'
import { nudgeAttention } from '../attention'
import { LoginNote, useAi, type Readiness } from '../AskWith'
import { BrowserAi } from '../BrowserAi'
import { browserShell } from '../browser-shell'
import { FreeAiCard } from '../FreeAi'
import { RunWithCard } from '../RunWith'
import { Button, ErrorBox, Fact, Facts, Field, Input, Loading, PageHeader, Select, StatusText, confirmDialog, toast } from '../ui'

// Models, Deployments and Memory moved to their own files with the other Operate screens.
export { Models } from './Models'
export { Deployments } from './Deployments'
export { Memory } from './Memory'

function ChatApiSettings({ providers, save }: { providers: Readiness[]; save: (patch: Record<string, unknown>) => Promise<boolean> }) {
  const [id, setId] = useState('deepseek')
  const [key, setKey] = useState('')
  const [url, setUrl] = useState<string>()
  const [model, setModel] = useState<string>()
  const [busy, setBusy] = useState(false)
  const provider = providers.find((p) => p.id === id)
  const api = provider?.api
  if (!provider || !api) return null
  const fromEnv = api.source === 'environment'
  const custom = id === 'compatible'
  const baseUrl = (url ?? api.baseUrl ?? '').trim()
  const modelId = (model ?? api.model).trim()
  const changedUrl = custom && baseUrl !== (api.baseUrl ?? '')
  const needsKey = !api.source || changedUrl
  const disabled = !modelId || (custom && !baseUrl) || (needsKey && !key.trim()) || (!key.trim() && modelId === api.model)
  const reset = () => { setKey(''); setUrl(undefined); setModel(undefined) }
  const submit = async (remove = false) => {
    if (remove && !(await confirmDialog({ title: 'Remove this saved key?', body: <p>Ask AI and workflow steps that use {provider.label} will lose access.</p>, confirmLabel: 'Remove key', tone: 'danger' }))) return
    setBusy(true)
    const chatApi = remove ? { id, apiKey: null } : { id, model: modelId, ...(key.trim() ? { apiKey: key.trim(), ...(custom ? { baseUrl } : {}) } : {}) }
    if (await save({ chatApi })) reset()
    setBusy(false)
  }
  return (
    <Fact title="DeepSeek, OpenAI and compatible APIs" hint="Choose the service that issued your key. You can use it for Ask AI, Build it and workflow models.">
      <form className="col" onSubmit={(e) => { e.preventDefault(); if (!disabled && !busy) void submit() }}>
        <div className="form-grid">
          <Field label="API provider"><Select disabled={busy} value={id} onChange={(e) => { reset(); setId(e.target.value) }}>
            {providers.filter((p) => p.api).map((p) => <option key={p.id} value={p.id}>{p.label.replace(' API key', '')}</option>)}
          </Select></Field>
          <Field label="Model ID" help="For Ask AI and Build it. Set workflow models under Models."><Input disabled={busy} value={model ?? api.model} onChange={(e) => setModel(e.target.value)} placeholder="Provider's exact model ID" /></Field>
        </div>
        {custom && <Field label="Base URL" help="Only use a service you trust with the key and prompts. Code Hands AI appends /chat/completions. Changing the URL requires a new key.">
          <Input type="url" disabled={busy || fromEnv} value={url ?? api.baseUrl ?? ''} onChange={(e) => setUrl(e.target.value)} placeholder="https://your-provider.example/v1" />
        </Field>}
        {custom && fromEnv && !api.baseUrl && <p className="small muted">Set COMPATIBLE_BASE_URL in the server environment alongside the key.</p>}
        {fromEnv ? <p>Using <code>{api.keyName}</code> from the server environment.</p> : (
          <Field label={api.source ? 'Replace saved API key' : 'API key'} help={`Saved in the encrypted local vault. ${api.keyName} takes priority when set.`}>
            <Input type="password" autoComplete="off" disabled={busy} value={key} onChange={(e) => setKey(e.target.value)} placeholder={api.source ? 'Leave empty to keep the current key' : 'Paste a key from the selected provider'} />
          </Field>
        )}
        <div className="row">
          <Button type="submit" loading={busy} disabled={disabled || busy}>Save API settings</Button>
          {api.source === 'settings' && <Button type="button" variant="quiet" disabled={busy} onClick={() => void submit(true)}>Remove saved key</Button>}
        </div>
      </form>
    </Fact>
  )
}

export function Settings() {
  const ai = useAi()
  const [key, setKey] = useState('')
  const [models, setModels] = useState<Record<string, string>>({})
  const [test, setTest] = useState<Record<string, any>>({})
  const [keyBusy, setKeyBusy] = useState(false)
  const s = ai.data?.settings
  /** True when it was saved: a failed save must not clear what was typed. */
  const save = async (patch: Record<string, unknown>) => {
    try {
      await PUT('/api/ai/settings', patch)
      ai.reload()
      toast('Saved.')
      return true
    } catch (e) {
      toast((e as Error).message, true)
      return false
    }
  }
  const runTest = async (id: string) => {
    setTest((t) => ({ ...t, [id]: 'busy' }))
    const r = await POST('/api/ai/test', { provider: id }).catch((e) => ({ ok: false, message: (e as Error).message }))
    setTest((t) => ({ ...t, [id]: r }))
  }
  const removeKey = async () => {
    if (!(await confirmDialog({ title: 'Remove the saved API key?', body: <p>The key is deleted from the encrypted store in this app’s data folder. Features that need it stop working until you paste a key again, or set <code>ANTHROPIC_API_KEY</code> in the environment. Your Claude Code and Codex logins are not affected.</p>, confirmLabel: 'Remove the key', tone: 'danger' }))) return
    await save({ anthropicApiKey: null })
  }
  if (browserShell()) return <BrowserAi save={save} />
  const keyOk = key.trim() === '' || key.trim().startsWith('sk-')
  return (
    <>
      <PageHeader title="AI settings" description="Use a signed-in CLI or an API key. Select a ready provider under Ask with. Each Test sends one real request and may incur charges." />
      <ErrorBox error={ai.error} onRetry={ai.reload} />
      {!ai.data ? <Loading what="AI settings" /> : (
        <Facts>
          <RunWithCard atOnce={s.localAtOnce} save={save} />
          <Fact title="Options" hint="Which login is used, and who is billed for it.">
            <ul className="ql">
              {ai.data.providers.map((p) => (
                <li key={p.id}><div className="ql-row">
                  <span className="ql-what" style={{ gap: 4 }}><StatusText tone={p.ready ? 'g' : undefined}><b>{p.label}</b></StatusText><span className="small muted">{p.detail}</span>
                    <LoginNote login={p.login} />
                    {test[p.id] && test[p.id] !== 'busy' && <span className="small" style={{ color: test[p.id].ok ? 'var(--good)' : 'var(--bad)' }}>{test[p.id].message}{test[p.id].ms ? ` (${test[p.id].ms} ms)` : ''}</span>}</span>
                  {p.id !== 'scripted' && <Button size="sm" disabled={!p.ready && !p.refused} loading={test[p.id] === 'busy'} onClick={() => runTest(p.id)} title="Makes one small real call">Test</Button>}
                </div></li>
              ))}
            </ul>
          </Fact>
          <FreeAiCard onSaved={ai.reload} />
          <ChatApiSettings providers={ai.data.providers} save={save} />
          <Fact title="Anthropic API key" hint="Used when you choose Anthropic API key under Ask with. Calls cost money at the API price.">
            {s.anthropicKey ? <p>A key is set from the <b>{s.anthropicKey.source}</b> (ends <code>{s.anthropicKey.hint.slice(3)}</code>).</p> : <p className="muted">No key yet.</p>}
            <form className="col" onSubmit={async (e) => { e.preventDefault(); if (!key.trim() || !keyOk) return; setKeyBusy(true); const ok = await save({ anthropicApiKey: key.trim() }); setKeyBusy(false); if (ok) setKey('') }}>
              <Field label="Paste a key" help="Kept encrypted in this app’s data folder on this machine, and never sent to the browser again. The environment variable ANTHROPIC_API_KEY is used first when it is set." error={keyOk ? undefined : 'An Anthropic key starts with sk-. Check what you pasted.'}><Input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-ant-..." /></Field>
              <div className="row"><Button type="submit" loading={keyBusy} disabled={!key.trim() || !keyOk}>Save key</Button>{s.anthropicKey?.source === 'settings' && <Button type="button" variant="quiet" onClick={removeKey}>Remove saved key</Button>}</div>
            </form>
          </Fact>
          <Fact title="Models" hint="Leave empty to use each tool's own default.">
            <div className="form-grid">
              {([['anthropicModel', 'Anthropic API model', 'claude-sonnet-5-5'], ['claudeModel', 'Claude Code CLI model', 'default'], ['codexModel', 'Codex CLI model', 'default']] as const).map(([k, label, ph]) => (
                <Field key={k} label={label}><Input type="text" value={models[k] ?? s[k] ?? ''} placeholder={ph} onChange={(e) => setModels({ ...models, [k]: e.target.value })} /></Field>
              ))}
            </div>
            <div className="row"><Button onClick={() => save(models).then((ok) => ok && setModels({}))} disabled={!Object.keys(models).length}>Save models</Button></div>
          </Fact>
          <Fact title="Claude Code and your subscription">
            <p>By default the Claude Code CLI does not see <code>ANTHROPIC_API_KEY</code>, so it uses your Claude subscription sign-in. Tick this box to pay with an API key instead, also for workflows that run with Claude Code. The line under the Claude Code CLI above says which sign-in is used.</p>
            <label className="check-row"><input type="checkbox" checked={!!s.claudeUseEnvKey} onChange={(e) => save({ claudeUseEnvKey: e.target.checked })} /> Let Claude Code use ANTHROPIC_API_KEY from the environment</label>
          </Fact>
        </Facts>
      )}
    </>
  )
}

