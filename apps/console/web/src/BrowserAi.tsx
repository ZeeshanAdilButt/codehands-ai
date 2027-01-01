import { useState } from 'react'
import { POST } from './api'
import { browserShell } from './browser-shell'
import { useAi, type Readiness } from './AskWith'
import { RunWithCard } from './RunWith'
import { Button, ErrorBox, Fact, Facts, Field, Input, Loading, PageHeader, Select, StatusText, confirmDialog } from './ui'

const NAMES: Record<string, string> = { anthropic: 'Anthropic', openai: 'OpenAI', deepseek: 'DeepSeek' }

/** AI settings of the version that runs in one browser tab: your own key, from a provider that answers a browser. */
export function BrowserAi({ save }: { save: (patch: Record<string, unknown>) => Promise<boolean> }) {
  const ai = useAi()
  const usage = browserShell()?.usage
  const [id, setId] = useState('anthropic')
  const [key, setKey] = useState('')
  const [model, setModel] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [test, setTest] = useState<Record<string, { ok: boolean; message: string } | 'busy'>>({})
  if (!ai.data) return <><PageHeader title="AI settings" /><ErrorBox error={ai.error} onRetry={ai.reload} />{!ai.error && <Loading what="AI settings" />}</>

  const { providers, settings } = ai.data
  const own = id === 'anthropic'
  const has = (p: Readiness) => (p.id === 'anthropic' ? !!settings.anthropicKey : !!p.api?.source)
  const cur = providers.find((p) => p.id === id)!
  const savedModel: string = (own ? settings.anthropicModel : cur.api?.model) ?? ''
  const newModel = model !== undefined && model.trim() !== savedModel ? model.trim() : undefined
  const change = async (patch: { key?: string | null; model?: string }) => {
    setBusy(true)
    const ok = await save(own
      ? { ...(patch.key !== undefined ? { anthropicApiKey: patch.key } : {}), ...(patch.model !== undefined ? { anthropicModel: patch.model } : {}) }
      : { chatApi: { id, ...(patch.key !== undefined ? { apiKey: patch.key } : {}), ...(patch.model ? { model: patch.model } : {}) } })
    if (ok) { setKey(''); setModel(undefined); ai.reload() }
    setBusy(false)
  }
  const remove = async () => {
    if (await confirmDialog({ title: `Remove the ${NAMES[id]} key?`, body: <p>It is deleted from this browser. Ask AI and workflow steps that use it stop working until you paste a key again.</p>, confirmLabel: 'Remove the key', tone: 'danger' })) await change({ key: null })
  }
  const runTest = async (p: string) => {
    setTest((t) => ({ ...t, [p]: 'busy' }))
    const r = await POST('/api/ai/test', { provider: p }).catch((e) => ({ ok: false, message: (e as Error).message }))
    setTest((t) => ({ ...t, [p]: r }))
  }
  return (
    <>
      <PageHeader title="AI settings" description="Ask AI needs a key of your own. The sample workflows also run without one, with practice answers." />
      <ErrorBox error={ai.error} onRetry={ai.reload} />
      <Facts>
        <Fact title="Your API key" hint="Your key stays in this browser and is sent only to the provider you choose here.">
          <form className="col" onSubmit={(e) => { e.preventDefault(); if (key.trim() || newModel !== undefined) void change({ ...(key.trim() ? { key: key.trim() } : {}), ...(newModel !== undefined ? { model: newModel } : {}) }) }}>
            <div className="form-grid">
              <Field label="AI provider"><Select disabled={busy} value={id} onChange={(e) => { setId(e.target.value); setKey(''); setModel(undefined) }}>
                {providers.filter((p) => NAMES[p.id]).map((p) => <option key={p.id} value={p.id}>{NAMES[p.id]}{has(p) ? ' (key saved)' : ''}</option>)}
              </Select></Field>
              <Field label="Model for Ask AI" help={own ? 'Empty means the usual one.' : undefined}><Input type="text" disabled={busy} value={model ?? savedModel} onChange={(e) => setModel(e.target.value)} placeholder="The usual one" /></Field>
            </div>
            <Field label={has(cur) ? 'Replace the key' : 'API key'} help="Use a key with a spending limit, and remove it when you share this computer. Each call is billed by the provider.">
              <Input type="password" autoComplete="off" disabled={busy} value={key} onChange={(e) => setKey(e.target.value)} placeholder={has(cur) ? 'Leave empty to keep the one you saved' : `Paste a key from ${NAMES[id]}`} />
            </Field>
            <div className="row">
              <Button type="submit" variant="primary" loading={busy} disabled={!key.trim() && newModel === undefined}>Save</Button>
              {has(cur) && <Button type="button" variant="quiet" disabled={busy} onClick={() => void remove()}>Remove the key</Button>}
            </div>
          </form>
        </Fact>
        {providers.some((p) => has(p) && NAMES[p.id]) && (
          <Fact title="Saved keys">
            <ul className="ql">
              {providers.filter((p) => has(p) && NAMES[p.id]).map((p) => {
                const t = test[p.id]
                return (
                  <li key={p.id}><div className="ql-row">
                    <span className="ql-what" style={{ gap: 4 }}><StatusText tone={p.ready ? 'g' : undefined}><b>{NAMES[p.id]}</b></StatusText><span className="small muted">{p.detail}</span>
                      {t && t !== 'busy' && <span className="small" style={{ color: t.ok ? 'var(--good)' : 'var(--bad)' }}>{t.message}</span>}</span>
                    <Button size="sm" loading={t === 'busy'} onClick={() => void runTest(p.id)} title="Makes one small call, which the provider may charge for">Test</Button>
                  </div></li>
                )
              })}
            </ul>
          </Fact>
        )}
        <RunWithCard save={save} />
        {usage && <Fact title="Optional analytics">
          <Button size="sm" onClick={usage.show}>Analytics choices</Button>
        </Fact>}
      </Facts>
    </>
  )
}
