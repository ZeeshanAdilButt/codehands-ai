import { useState } from 'react'
import { ApiError, PUT, useGet } from './api'
import { Button, Fact, Field, Input, Loading, Notice, Select, confirmDialog, toast } from './ui'

interface FreeAiView { onThisComputer: boolean; ollama: { running: boolean; models: { name: string; gb: number }[] }; now: { kind: 'ollama' | 'gemini' | 'other'; model: string; baseUrl: string } | null }

/** AI without a paid account: a model on this computer, or Google's free key. Each is one click, then it is a choice like any other. */
export function FreeAiCard({ onSaved }: { onSaved: () => void }) {
  const v = useGet<FreeAiView>('/api/ai/free')
  const [picked, setPicked] = useState('')
  const [key, setKey] = useState('')
  const [gemini, setGemini] = useState('gemini-3.8-flash')
  const [busy, setBusy] = useState<'ollama' | 'gemini' | null>(null)
  const d = v.data

  const use = async (b: { kind: 'ollama' | 'gemini'; model: string; apiKey?: string; replace?: boolean }) => {
    setBusy(b.kind)
    try {
      await PUT('/api/ai/free', b)
      setKey('')
      v.reload()
      onSaved()
      toast(`${b.model} is ready. Pick it under Run workflows with, or under Ask with.`)
    } catch (e) {
      const again = e instanceof ApiError && (e.body as { replaces?: boolean } | undefined)?.replaces
      if (!again) toast((e as Error).message, true)
      else if (await confirmDialog({ title: 'Replace the saved compatible API?', body: `${(e as Error).message} Its key is deleted from this computer.`, confirmLabel: 'Replace it' })) await use({ ...b, replace: true })
    } finally {
      setBusy(null)
    }
  }

  const models = d?.ollama.models ?? []
  const model = picked || (d?.now?.kind === 'ollama' && models.some((m) => m.name === d.now!.model) ? d.now.model : models[0]?.name ?? '')
  return (
    <Fact title="Free AI" hint="Two ways to use Code Hands AI without a paid account." actions={d?.onThisComputer ? <Button size="sm" onClick={v.reload}>Check again</Button> : undefined}>
      {!d ? v.error ? <Notice tone="bad">{v.error}</Notice> : <Loading what="the free choices" /> : (
        <>
          {d.now && d.now.kind !== 'other' && <p>In use: <b>{d.now.model}</b>, {d.now.kind === 'ollama' ? 'on this computer' : 'with a Google Gemini key'}.</p>}
          {d.onThisComputer && (
            <section className="col" aria-labelledby="free-local" style={{ gap: 'var(--s2)' }}>
              <h3 id="free-local">On this computer, with Ollama</h3>
              <p className="muted">Nothing leaves this computer, and there is no account. Speed depends on this computer: without a graphics card, answers can take minutes.</p>
              {!d.ollama.running ? <p>Ollama was not found. Install it from <a href="https://ollama.com/download" target="_blank" rel="noreferrer">ollama.com</a>, open it, then press Check again.</p>
                : !models.length ? <p>Ollama is open, but it has no model yet. In a terminal, run <code>ollama pull</code> with the name of a model from <a href="https://ollama.com/search" target="_blank" rel="noreferrer">its list</a>, then press Check again.</p> : (
                  <div className="row" style={{ alignItems: 'flex-end' }}>
                    <Field label="Model"><Select value={model} disabled={!!busy} onChange={(e) => setPicked(e.target.value)}>{models.map((m) => <option key={m.name} value={m.name}>{m.name}{m.gb ? ` (${m.gb} GB)` : ''}</option>)}</Select></Field>
                    <Button loading={busy === 'ollama'} disabled={!!busy} onClick={() => void use({ kind: 'ollama', model })}>Use this model</Button>
                  </div>
                )}
              {models.length > 0 && <p className="small muted">Ask AI sends long texts. In Ollama’s settings, set the context length to 32k or more, or it may silently miss the start of the text.</p>}
            </section>
          )}
          <section className="col" aria-labelledby="free-gemini" style={{ gap: 'var(--s2)' }}>
            <h3 id="free-gemini">With a free Google Gemini key</h3>
            <p className="muted">Get a key with a Google account at <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer">Google AI Studio</a>. The free plan has a daily limit, and Google may use what you send to improve its products. Do not send real client data with it.</p>
            <form className="col" onSubmit={(e) => { e.preventDefault(); if (key.trim() && gemini.trim() && !busy) void use({ kind: 'gemini', model: gemini.trim(), apiKey: key.trim() }) }}>
              <div className="form-grid">
                <Field label="Gemini key"><Input type="password" autoComplete="off" disabled={!!busy} value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste the key" /></Field>
                <Field label="Gemini model"><Input disabled={!!busy} value={gemini} onChange={(e) => setGemini(e.target.value)} /></Field>
              </div>
              <div className="row"><Button type="submit" loading={busy === 'gemini'} disabled={!key.trim() || !gemini.trim() || !!busy}>Save and use</Button></div>
            </form>
          </section>
        </>
      )}
    </Fact>
  )
}
