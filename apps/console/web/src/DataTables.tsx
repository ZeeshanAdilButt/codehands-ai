import { useState } from 'react'
import { POST, PUT, useGet } from './api'
import { Button, Card, ErrorBox, Loading, Notice, Textarea, confirmDialog, toast } from './ui'

interface View {
  content: string | null
  error?: string
  plan?: { changes: { table: string; text: string }[]; statements: string[]; refused: string[]; hash: string }
  tables: { name: string; columns: Record<string, string>; key: string[]; required: string[] }[]
  history: { table: string; statements: string[]; by: string | null; at: string }[]
}

const EXAMPLE = `# column types: text, integer, number, boolean, date, timestamp, json
tables:
  orders:
    columns:
      order_no: text
      customer: text
      total: number
      received_at: timestamp
    key: [order_no]
    required: [customer]
`
const sql = (statements: string[]) => statements.map((s) => s + ';').join('\n\n')

/** The client's own database tables: edit tables.yaml, read the SQL it means, and (owner only) run it. */
export function DataTables({ name, owner }: { name: string; owner: boolean }) {
  const view = useGet<View>(`/api/clients/${name}/tables`)
  const [draft, setDraft] = useState<string>()
  const [busy, setBusy] = useState<'save' | 'apply'>()
  const [error, setError] = useState<string>()
  const d = view.data
  const saved = d?.content ?? ''
  const text = draft ?? saved
  const dirty = draft !== undefined && draft !== saved

  const act = async (what: 'save' | 'apply', run: () => Promise<unknown>, done: string) => {
    setBusy(what)
    setError(undefined)
    try {
      await run()
      setDraft(undefined)
      toast(done)
    } catch (e) {
      setError((e as Error).message)
    }
    view.reload()
    setBusy(undefined)
  }
  const save = () => act('save', () => PUT(`/api/clients/${name}/tables`, { content: text }), 'Saved tables.yaml. Nothing in the database changed.')
  const apply = async () => {
    const plan = d!.plan!
    const body = <p>The SQL shown on this screen runs on the database of this installation. It only adds: no table, column or row is removed or rewritten.</p>
    if (!(await confirmDialog({ title: 'Apply to the database?', body, confirmLabel: 'Apply' }))) return
    await act('apply', () => POST(`/api/clients/${name}/tables/apply`, { hash: plan.hash }), 'Applied to the database.')
  }

  return (
    <Card title="Data tables" description={<>Tables of this workspace's own, declared in <code>tables.yaml</code>. Steps reach them with the <code>table-insert</code>, <code>table-find</code> and <code>table-update</code> tools. Test runs write rows of their own, apart from live ones.</>}>
      <ErrorBox error={view.error} onRetry={view.reload} />
      {!d ? <Loading what="the data tables" /> : (
        <div className="col">
          {d.tables.length > 0 && (
            <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
              {d.tables.map((t) => (
                <div key={t.name} className="list-item">
                  <span className="col" style={{ gap: 0 }}>
                    <b>{t.name}</b>
                    <span className="small muted">{Object.entries(t.columns).map(([c, type]) => `${c} (${type}${t.key.includes(c) ? ', key' : t.required.includes(c) ? ', required' : ''})`).join(', ')}</span>
                  </span>
                </div>
              ))}
            </div>
          )}
          {d.content === null && draft === undefined ? (
            <div className="row"><Button onClick={() => setDraft(EXAMPLE)}>Declare a table</Button><span className="small muted">Starts tables.yaml from an example. Nothing is saved yet.</span></div>
          ) : (
            <>
              <Textarea className="mono code-edit" wrap="off" spellCheck={false} rows={12} value={text} onChange={(e) => setDraft(e.target.value)} aria-label="tables.yaml" />
              <div className="row">
                <Button variant="primary" disabled={!dirty || !!busy} loading={busy === 'save'} onClick={() => void save()}>Save tables.yaml</Button>
                {dirty && <Button disabled={!!busy} onClick={() => setDraft(undefined)}>Discard my changes</Button>}
              </div>
            </>
          )}
          <ErrorBox error={error} />
          {dirty ? <p className="muted small">Save to see the SQL for your edit.</p> : (
            <>
              <ErrorBox error={d.error} />
              {d.plan && d.plan.refused.length > 0 && (
                <Notice tone="bad">
                  <b>Nothing can be applied until this is put right.</b>
                  <ul style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{d.plan.refused.map((r) => <li key={r}>{r}</li>)}</ul>
                </Notice>
              )}
              {d.plan && d.plan.statements.length > 0 && (
                <>
                  <Notice tone="warn"><b>Not in the database yet:</b> {d.plan.changes.map((c) => `${c.table}: ${c.text}`).join('; ')}.</Notice>
                  <pre className="json" tabIndex={0} aria-label="SQL that will run">{sql(d.plan.statements)}</pre>
                  {owner ? (
                    <div className="row"><Button variant="primary" loading={busy === 'apply'} disabled={!!busy} onClick={() => void apply()}>Apply to the database</Button><span className="small muted">Runs exactly this SQL, all of it or none.</span></div>
                  ) : <p className="muted small">Only the agency owner can apply this.</p>}
                </>
              )}
              {d.content !== null && d.plan && d.plan.statements.length === 0 && d.plan.refused.length === 0 && <p className="muted small">The database matches this file.</p>}
            </>
          )}
          {d.history.length > 0 && (
            <details>
              <summary>Applied changes ({d.history.length})</summary>
              {d.history.map((h, i) => (
                <div key={i} className="col" style={{ marginTop: 'var(--s2)' }}>
                  <span className="small muted">{new Date(h.at).toLocaleString()}, {h.table}{h.by ? `, by ${h.by}` : ''}</span>
                  <pre className="json" tabIndex={0}>{sql(h.statements)}</pre>
                </div>
              ))}
            </details>
          )}
        </div>
      )}
    </Card>
  )
}
