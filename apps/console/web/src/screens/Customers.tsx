import { useEffect, useState } from 'react'
import { PATCH, POST, go, useGet } from '../api'
import { RULE_KINDS, mailRule, ruleLabel, ruleOf, ruleValue, rulesInShort, type Rule } from '../customer-view'
import { promptLink } from '../PromptEditor'
import { linesOfUse, textState, type CustomerText, type PromptUse } from '../prompt-view'
import { Async, EmptyState, Section, StatusPill, ago, exact, num, pct, plural, short, usd, useAct } from '../operate-ui'
import { Button, Chip, DataTable, Dialog, Fact, Facts, Field, IconButton, Input, Notice, PageHeader, Select, Textarea, confirmDialog, toast } from '../ui'
import { useWorkflowNames } from '../workflow-names'
import '../customers.css'

interface CustomerItem {
  id: string; name: string; active: boolean; values: Record<string, string>; match: Rule[]; workflows: Record<string, string>; note: string | null
  runs: number; finished: number; failed: number; costUsd: number; success: number | null; lastRunAt: string | null
}
interface CustomerList { days: number; customers: CustomerItem[]; unlisted: { id: string; runs: number; texts: number }[] }

const link = (id: string) => `#/customers/${encodeURIComponent(id)}`

export function Customers() {
  const list = useGet<CustomerList>('/v1/customers')
  const [adding, setAdding] = useState<{ id?: string }>()
  const [archived, setArchived] = useState(false)
  const all = list.data?.customers ?? []
  const shown = all.filter((c) => c.active || archived)
  const gone = all.filter((c) => !c.active).length
  return (
    <>
      <PageHeader title="Customers" description={list.data && all.length > 0 ? `${plural(shown.length, 'customer')}, ${plural(shown.reduce((n, c) => n + c.runs, 0), 'run')} in the last ${list.data.days} days.` : 'The businesses and people who write to you.'} actions={<Button variant="primary" onClick={() => setAdding({})}>Add a customer</Button>} />
      <Async state={list} what="the customers" rows={6}>{() => (
        <>
          <Section flush>
            <DataTable<CustomerItem> caption="Customers" rows={shown} rowKey={(c) => c.id} rowHref={(c) => link(c.id)}
              empty={<EmptyState title="No customers yet">Every customer gets the same prompts and workflows. Add one to give them their own tone or their own workflow.</EmptyState>}
              columns={[
                { key: 'name', header: 'Customer', primary: true, sort: (c) => c.name, cell: (c) => <>{c.name}{!c.active && <> <Chip>archived</Chip></>}</> },
                { key: 'by', header: 'Recognised by', secondary: true, cell: (c) => (c.match.length ? <span className="op-wrap">{rulesInShort(c.match)}</span> : <span className="muted">Not by a rule yet</span>) },
                { key: 'runs', header: `Runs in ${list.data!.days} days`, align: 'right', sort: (c) => c.runs, cell: (c) => num(c.runs) },
                { key: 'ok', header: 'Success', align: 'right', sort: (c) => c.success, cell: (c) => pct(c.success) },
                { key: 'cost', header: 'Cost', align: 'right', sort: (c) => c.costUsd, cell: (c) => usd(c.costUsd) },
                { key: 'last', header: 'Last run', sort: (c) => c.lastRunAt, cell: (c) => <span className="muted" title={exact(c.lastRunAt)}>{c.lastRunAt ? ago(c.lastRunAt) : 'Never'}</span> },
              ]} />
          </Section>
          {gone > 0 && <div><Button size="sm" variant="quiet" aria-pressed={archived} onClick={() => setArchived(!archived)}>{archived ? 'Hide archived' : `Show ${gone} archived`}</Button></div>}
          {list.data!.unlisted.length > 0 && (
            <Section title="Seen in runs, not added yet" hint="Add one to give them rules, values or a text of their own.">
              <div className="cu-rows">
                {list.data!.unlisted.map((u) => (
                  <div key={u.id}>
                    <span className="what"><b>{u.id}</b><span className="small muted">{[u.runs > 0 && plural(u.runs, 'run'), u.texts > 0 && plural(u.texts, 'prompt text')].filter(Boolean).join(', ')}</span></span>
                    <Button size="sm" onClick={() => setAdding({ id: u.id })} aria-label={`Add ${u.id} as a customer`}>Add</Button>
                  </div>
                ))}
              </div>
            </Section>
          )}
        </>
      )}</Async>
      {adding && <AddCustomer id={adding.id} onClose={() => setAdding(undefined)} />}
    </>
  )
}

function AddCustomer({ id, onClose }: { id?: string; onClose: () => void }) {
  const [name, setName] = useState(id ?? '')
  const [mail, setMail] = useState('')
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const save = async () => {
    if (!name.trim() || busy) return
    setBusy(true)
    setError(undefined)
    try {
      const c = await POST<{ id: string }>('/v1/customers', { id, name, match: mail.trim() ? [mailRule(mail)] : [] })
      onClose()
      go(link(c.id).slice(1))
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog as="form" title={id ? `Add ${id} as a customer` : 'Add a customer'} size="sm" onClose={onClose} onSubmit={save} busy={busy}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!name.trim()}>Add the customer</Button></>}>
      <Field label="Name"><Input autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Mail domain or address" optional help="Mail from here is theirs, like contoso.example." error={error}><Input value={mail} onChange={(e) => setMail(e.target.value)} /></Field>
    </Dialog>
  )
}

export function Customer({ id }: { id: string }) {
  const c = useGet<CustomerItem>(`/v1/customers/${encodeURIComponent(id)}`)
  const { busy, act } = useAct(c.reload)
  const [editing, setEditing] = useState(false)
  const crumbs = [{ label: 'Customers', href: '#/customers' }]
  const d = c.data
  if (!d) return <><PageHeader title={c.error ? 'Customer' : <span className="muted">Loading</span>} breadcrumbs={crumbs} /><Async state={c} what="the customer" rows={8}>{() => null}</Async></>
  const change = (key: string, patch: object, ok: string) => act(key, () => PATCH(`/v1/customers/${encodeURIComponent(id)}`, patch), ok)
  const archive = async () => {
    const ok = await confirmDialog({ title: `Archive ${d.name}?`, body: 'Their messages are no longer recognised and go to the normal workflow. Runs, prompts and values stay, and you can bring them back.', confirmLabel: 'Archive' })
    if (ok) await act('archive', () => POST(`/v1/customers/${encodeURIComponent(id)}/archive`), `${d.name} is archived.`)
  }
  return (
    <>
      <PageHeader title={d.name} breadcrumbs={crumbs}
        description={<>{plural(d.runs, 'run')} in 30 days{d.success !== null && <>, {pct(d.success)} succeeded</>}{d.runs > 0 && <>, {usd(d.costUsd)}</>}.{d.note && <> {d.note}</>}</>}
        actions={<><Button onClick={() => setEditing(true)}>Edit</Button>{d.active && <Button disabled={!!busy} onClick={archive}>Archive</Button>}</>} />
      {!d.active && <Notice tone="warn" action={<Button size="sm" loading={busy === 'restore'} onClick={() => act('restore', () => POST(`/v1/customers/${encodeURIComponent(id)}/restore`), `${d.name} is back.`)}>Bring back</Button>}>This customer is archived, so no message is recognised as theirs.</Notice>}
      <Facts>
        <Recognise c={d} busy={!!busy} change={change} />
        <TheirPrompts id={id} name={d.name} />
        <Values key={JSON.stringify(d.values)} values={d.values} busy={busy === 'values'} save={(values) => change('values', { values }, 'Saved. The next run uses it.')} />
        <TheirWorkflows workflows={d.workflows} busy={!!busy} save={(workflows, ok) => change('workflows', { workflows }, ok)} />
      </Facts>
      <TheirRuns id={id} />
      {editing && <EditCustomer c={d} onClose={() => setEditing(false)} save={(p) => change('edit', p, 'Saved.')} />}
    </>
  )
}

function EditCustomer({ c, onClose, save }: { c: CustomerItem; onClose: () => void; save: (p: object) => Promise<boolean> }) {
  const [name, setName] = useState(c.name)
  const [note, setNote] = useState(c.note ?? '')
  const submit = async () => { if (name.trim() && (await save({ name, note: note.trim() || null }))) onClose() }
  return (
    <Dialog as="form" title={`Edit ${c.name}`} size="sm" onClose={onClose} onSubmit={submit} footer={<><Button onClick={onClose}>Cancel</Button><Button type="submit" variant="primary" disabled={!name.trim()}>Save</Button></>}>
      <Field label="Name"><Input autoFocus value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></Field>
      <Field label="Note" optional help="For your team. The model does not see it."><Textarea rows={3} maxLength={2000} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Dialog>
  )
}

function TheirPrompts({ id, name }: { id: string; name: string }) {
  const texts = useGet<CustomerText[]>(`/v1/customer-texts?customer=${encodeURIComponent(id)}`)
  const prompts = useGet<{ key: string }[]>('/v1/prompts')
  const uses = useGet<Record<string, PromptUse[]>>('/v1/prompt-use')
  const [pick, setPick] = useState('')
  const rest = (prompts.data ?? []).filter((p) => !texts.data?.some((t) => t.key === p.key))
  // one prompt needs no choice; of several none is picked for them, or the text ends up on the wrong one
  const chosen = pick || (rest.length === 1 ? rest[0]!.key : '')
  const boxes = (k: string) => [...new Set(linesOfUse(uses.data?.[k] ?? []).map((u) => u.boxes))].join(', ')
  return (
    <Fact title="Their prompts" hint="What the AI is told">
      <Async state={texts} what="their prompts" rows={2}>{() => (
        <>
          {texts.data!.length > 0 && (
            <div className="cu-rows">
              {texts.data!.map((t) => (
                <div key={t.key}>
                  <span className="what"><a href={promptLink(t.key, id)}><b>{t.key}</b></a><span className="small muted">{textState(t)}</span></span>
                </div>
              ))}
            </div>
          )}
          {rest.length > 0 ? (
            <div className="cu-form">
              <Field label={texts.data!.length ? 'Another prompt' : `${name} gets the same prompts as everyone`}><Select value={chosen} onChange={(e) => setPick(e.target.value)}>{rest.length > 1 && <option value="">Pick a prompt</option>}{rest.map((p) => <option key={p.key} value={p.key}>{p.key}{boxes(p.key) && ` (${boxes(p.key)})`}</option>)}</Select></Field>
              <Button disabled={!chosen} onClick={() => go(promptLink(chosen, id).slice(1))}>Write their own</Button>
            </div>
          ) : prompts.data && !texts.data!.length && <p className="small muted">There are no prompts yet. They appear when a workflow is deployed.</p>}
        </>
      )}</Async>
    </Fact>
  )
}

function TheirRuns({ id }: { id: string }) {
  const { nameOf } = useWorkflowNames()
  const runs = useGet<{ total: number; items: { id: string; workflow: string; status: string; createdAt: string; costUsd: number }[] }>(`/v1/run-list?mode=live&limit=6&customer=${encodeURIComponent(id)}`)
  return (
    <Section flush title="Recent runs" actions={(runs.data?.total ?? 0) > 6 && <a className="small" href={`#/runs?customer=${encodeURIComponent(id)}`}>All {num(runs.data!.total)}</a>}>
      <Async state={runs} what="their runs" rows={3}>{() => (
        <DataTable caption="Recent runs" rows={runs.data!.items} rowKey={(r) => r.id} rowHref={(r) => `#/runs/${r.id}`} empty={<p className="small muted" style={{ padding: 'var(--s4)' }}>No runs yet.</p>} columns={[
          { key: 'when', header: 'Started', primary: true, cell: (r) => <span title={`${exact(r.createdAt)}, run ${short(r.id)}`}>{ago(r.createdAt)}</span> },
          { key: 'wf', header: 'Workflow', cell: (r) => <span className="op-wrap">{nameOf(r.workflow)}</span> },
          { key: 'status', header: 'Status', cell: (r) => <StatusPill status={r.status} /> },
          { key: 'cost', header: 'Cost', align: 'right', cell: (r) => usd(r.costUsd) },
        ]} />
      )}</Async>
    </Section>
  )
}

type Change = (key: string, patch: object, ok: string) => Promise<boolean>
function Recognise({ c, busy, change }: { c: CustomerItem; busy: boolean; change: Change }) {
  const [adding, setAdding] = useState(false)
  const [testing, setTesting] = useState(false)
  const [kind, setKind] = useState<Rule['kind']>('domain')
  const [place, setPlace] = useState('')
  const [value, setValue] = useState('')
  const named = kind === 'field' || kind === 'header'
  const add = async () => {
    if (await change('rule', { match: [...c.match, ruleOf(kind, place, value)] }, 'Added.')) { setAdding(false); setPlace(''); setValue('') }
  }
  return (
    <Fact title="Recognised by" hint="How a message becomes theirs" actions={<><Button size="sm" variant="quiet" onClick={() => setTesting(true)}>Try a message</Button>{!adding && <Button size="sm" onClick={() => setAdding(true)}>Add a rule</Button>}</>}>
      {c.match.length > 0 ? (
        <div className="cu-rows">
          {c.match.map((r, i) => (
            <div key={i}>
              <span className="what"><span>{ruleValue(r)}</span><span className="small muted">{ruleLabel(r.kind)}</span></span>
              <IconButton icon="trash" size="sm" label={`Remove ${ruleValue(r)}`} disabled={busy} onClick={() => change('rule', { match: c.match.filter((_, j) => j !== i) }, 'Removed.')} />
            </div>
          ))}
        </div>
      ) : !adding && <p className="small muted">No rule yet, so only a call that names {c.name} is theirs.</p>}
      {adding && (
        <form className="col" onSubmit={(e) => { e.preventDefault(); void add() }}>
          <Field label="Look at"><Select autoFocus value={kind} onChange={(e) => setKind(e.target.value as Rule['kind'])}>{RULE_KINDS.map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}</Select></Field>
          {named && <Field label={kind === 'field' ? 'Field' : 'Header'}><Input value={place} placeholder={kind === 'field' ? 'order.account' : 'X-Shop'} onChange={(e) => setPlace(e.target.value)} /></Field>}
          <Field label={named ? 'Is' : ruleLabel(kind)} help={kind === 'field' ? 'Several values: put a comma between them.' : undefined}><Input value={value} placeholder={kind === 'domain' ? 'contoso.example' : kind === 'address' ? 'orders@contoso.example' : ''} onChange={(e) => setValue(e.target.value)} /></Field>
          <div className="row"><Button type="submit" size="sm" variant="primary" disabled={busy || !value.trim() || (named && !place.trim())}>Add the rule</Button><Button size="sm" onClick={() => setAdding(false)}>Cancel</Button></div>
        </form>
      )}
      {testing && <TryMessage c={c} onClose={() => setTesting(false)} />}
    </Fact>
  )
}

interface MatchResult { customer: { id: string; name: string } | null; rule: Rule | null; unclear: string[]; isThis: boolean }
function TryMessage({ c, onClose }: { c: CustomerItem; onClose: () => void }) {
  const [sample, setSample] = useState('')
  const [result, setResult] = useState<MatchResult>()
  const { busy, act } = useAct()
  const look = () => act('try', async () => setResult(await POST<MatchResult>(`/v1/customers/${encodeURIComponent(c.id)}/match-test`, { sample })))
  return (
    <Dialog as="form" title="Whose message is this?" onClose={onClose} onSubmit={() => { if (sample.trim()) void look() }} footer={<><Button onClick={onClose}>Close</Button><Button type="submit" variant="primary" loading={busy === 'try'} disabled={!sample.trim()}>Look</Button></>}>
      <Field label="An email with its From line, an address, or the JSON of a request" help="It is not saved."><Textarea autoFocus className="mono" rows={8} value={sample} onChange={(e) => { setSample(e.target.value); setResult(undefined) }} /></Field>
      <div aria-live="polite">
        {result && (result.customer
          ? <Notice tone={result.isThis ? 'good' : 'warn'}>{result.customer.name}, by the {ruleLabel(result.rule!.kind).toLowerCase()}: {ruleValue(result.rule!)}.</Notice>
          : <Notice tone="warn">{result.unclear.length ? `Not clear: rules of ${result.unclear.join(' and ')} fit. The run would have no customer.` : 'Nobody. The run would have no customer.'}</Notice>)}
      </div>
    </Dialog>
  )
}

function Values({ values, busy, save }: { values: Record<string, string>; busy: boolean; save: (v: Record<string, string>) => void }) {
  const [rows, setRows] = useState(() => Object.entries(values))
  const kept = rows.filter(([k, v]) => k.trim() || v.trim())
  const dirty = JSON.stringify(kept) !== JSON.stringify(Object.entries(values))
  const set = (i: number, at: 0 | 1, text: string) => setRows(rows.map((r, j) => (j === i ? (at === 0 ? [text, r[1]] : [r[0], text]) : r)))
  const submit = () => {
    const names = kept.map(([k]) => k.trim())
    const twice = names.find((n, i) => names.indexOf(n) !== i)
    if (twice) toast(`There are two values named "${twice}".`, true)
    else save(Object.fromEntries(kept.map(([k, v]) => [k.trim(), v])))
  }
  return (
    <Fact title="Their values" hint={<>A prompt takes one in with {'{{customer.tone}}'}</>} actions={<Button size="sm" onClick={() => setRows([...rows, ['', '']])}>Add a value</Button>}>
      {rows.length === 0 && !dirty && <p className="small muted">None yet. A value is a small fact, such as their tone or their currency.</p>}
      {rows.length > 0 && (
        <form className="col" style={{ gap: 'var(--s2)' }} onSubmit={(e) => { e.preventDefault(); submit() }}>
          {rows.map(([k, v], i) => (
            <div key={i} className="cu-value">
              <Input aria-label={`Name of value ${i + 1}`} placeholder="tone" value={k} onChange={(e) => set(i, 0, e.target.value)} />
              <Input aria-label={k ? `Value of ${k}` : `Value ${i + 1}`} placeholder="short and friendly" value={v} onChange={(e) => set(i, 1, e.target.value)} />
              <IconButton icon="trash" size="sm" label={`Remove ${k || 'this value'}`} onClick={() => setRows(rows.filter((_, j) => j !== i))} />
            </div>
          ))}
          {dirty && <div className="row"><Button type="submit" size="sm" variant="primary" loading={busy}>Save</Button><Button size="sm" onClick={() => setRows(Object.entries(values))}>Discard</Button></div>}
        </form>
      )}
      {rows.length === 0 && dirty && <div className="row"><Button size="sm" variant="primary" loading={busy} onClick={submit}>Save</Button><Button size="sm" onClick={() => setRows(Object.entries(values))}>Discard</Button></div>}
    </Fact>
  )
}

function TheirWorkflows({ workflows, busy, save }: { workflows: Record<string, string>; busy: boolean; save: (w: Record<string, string>, ok: string) => Promise<boolean> }) {
  const { nameOf } = useWorkflowNames()
  const all = useGet<{ name: string; labels: Record<string, unknown> }[]>('/v1/workflows')
  const [adding, setAdding] = useState(false)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const names = (all.data ?? []).map((w) => w.name)
  const live = (w: string) => !all.data || !!all.data.find((x) => x.name === w)?.labels.live
  useEffect(() => setTo(''), [from])
  const rows = Object.entries(workflows)
  const without = (w: string) => Object.fromEntries(rows.filter(([f]) => f !== w))
  return (
    <Fact title="Their workflows" hint="Where their messages go" actions={!adding && names.length > 1 && <Button size="sm" onClick={() => setAdding(true)}>Use another one</Button>}>
      {rows.length > 0 ? (
        <div className="cu-rows">
          {rows.map(([f, t]) => (
            <div key={f}>
              <span className="what"><span><a href={`#/workflow/${encodeURIComponent(t)}`}>{nameOf(t)}</a> instead of {nameOf(f)}</span>{!live(t) && <span className="small muted">{nameOf(t)} is not live, so {nameOf(f)} runs for now</span>}</span>
              <IconButton icon="trash" size="sm" label={`Use ${nameOf(f)} again`} disabled={busy} onClick={() => save(without(f), `${nameOf(f)} runs for them again.`)} />
            </div>
          ))}
        </div>
      ) : !adding && <p className="small muted">The same as everyone.</p>}
      {adding && (
        <form className="col" onSubmit={(e) => { e.preventDefault(); void save({ ...workflows, [from]: to }, 'Saved. Their next message goes there.').then((ok) => { if (ok) { setAdding(false); setFrom('') } }) }}>
          <Field label="Instead of"><Select autoFocus value={from} onChange={(e) => setFrom(e.target.value)}><option value="">Pick a workflow</option>{names.map((n) => <option key={n} value={n}>{nameOf(n)}</option>)}</Select></Field>
          <Field label="Use" help={to && !live(to) ? `${nameOf(to)} is not live yet. Until it is, ${nameOf(from)} runs.` : undefined}><Select value={to} disabled={!from} onChange={(e) => setTo(e.target.value)}><option value="">Pick a workflow</option>{names.filter((n) => n !== from).map((n) => <option key={n} value={n}>{nameOf(n)}</option>)}</Select></Field>
          <div className="row"><Button type="submit" size="sm" variant="primary" disabled={busy || !from || !to}>Save</Button><Button size="sm" onClick={() => setAdding(false)}>Cancel</Button></div>
        </form>
      )}
    </Fact>
  )
}
