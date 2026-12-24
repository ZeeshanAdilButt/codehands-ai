import { useState } from 'react'
import { POST, useGet } from '../api'
import { Button, Dialog, Field, Icon, Input, Menu, PageHeader, Select, Textarea } from '../ui'
import { Async, Confirm, EmptyState, Segmented, SearchBox, WorkflowSelect, ago, exact, learnedFrom, plural, short, useAct } from '../operate-ui'

interface Mem { id: string; scope: 'global' | 'workflow' | 'node' | 'customer'; scopeRef: string | null; text: string; status: 'proposed' | 'approved' | 'rejected' | 'retired'; uses: number; proposedBy: string | null; approvedBy: string | null; sourceRunId: string | null; evidence: { kind: 'correction' | 'label'; runId: string }[] | null; validFrom: string | null; validTo: string | null; createdAt: string | null }

/** Where a memory came from: what it was learned from, the one run a person wrote it from, or nowhere but a person. */
function Source({ m }: { m: Mem }) {
  if (m.evidence?.length) {
    const count = (kind: string) => m.evidence!.filter((e) => e.kind === kind).length
    const runs = [...new Set(m.evidence.map((e) => e.runId))]
    return <>Learned from {learnedFrom(count('correction'), count('label'))}: {runs.map((r) => <a key={r} className="op-mono" style={{ marginRight: 'var(--s2)' }} href={`#/runs/${r}`}>{short(r)}</a>)}</>
  }
  if (m.sourceRunId) return <>From a correction on run <a className="op-mono" href={`#/runs/${m.sourceRunId}`}>{short(m.sourceRunId)}</a></>
  return <>Written by hand{m.proposedBy ? ` by ${m.proposedBy}` : ''}</>
}

const SCOPES: Record<string, string> = { global: 'Everywhere', workflow: 'One workflow', node: 'One step', customer: 'One customer' }
const scopeWords = (m: Mem) => (m.scope === 'global' ? 'Every workflow in this workspace' : m.scope === 'workflow' ? `All of ${m.scopeRef}` : m.scope === 'node' ? `The step ${(m.scopeRef ?? '').split('/')[1] ?? ''} of ${(m.scopeRef ?? '').split('/')[0]}` : `The customer ${m.scopeRef}`)
/** What a person needs to know about where a note stands, in the column at the right. */
function Standing({ m }: { m: Mem }) {
  if (m.status === 'proposed') return <><b>Waits for you</b><span className="small muted" title={exact(m.createdAt)}>Written {ago(m.createdAt)}</span></>
  if (m.status === 'rejected') return <><b>Rejected</b><span className="small muted">Never used</span></>
  return <><b>{m.uses === 0 ? 'Not used yet' : `Used ${plural(m.uses, 'time')}`}</b><span className="small muted" title={exact(m.validFrom)}>{m.status === 'retired' ? `Forgotten${m.validTo ? ` ${ago(m.validTo)}` : ''}` : `Approved${m.validFrom ? ` ${ago(m.validFrom)}` : ''}`}</span></>
}

const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1)

/** Which heading a note sits under when the list is grouped by workflow. */
const groupOf = (m: Mem) => (m.scope === 'global' ? 'Everywhere' : m.scope === 'customer' ? 'Customers' : (m.scopeRef ?? '').split('/')[0] || 'Unknown')
const groupRank = (name: string) => (name === 'Everywhere' ? 0 : name === 'Customers' ? 2 : 1)

/** Only a step or workflow note that is still alive can be shared wider. */
const canWiden = (m: Mem) => (m.status === 'proposed' || m.status === 'approved') && (m.scope === 'node' || m.scope === 'workflow')

export function Memory() {
  const [status, setStatus] = useState('proposed')
  const [scope, setScope] = useState('')
  const [q, setQ] = useState('')
  const [group, setGroup] = useState('none')
  const u = new URLSearchParams()
  if (status && status !== 'all') u.set('status', status)
  if (scope) u.set('scope', scope)
  if (q) u.set('q', q)
  const m = useGet<Mem[]>(`/v1/memories?${u}`)
  const counts = useGet<Mem[]>('/v1/memories')
  const { busy, act } = useAct(() => (m.reload(), counts.reload()))
  const [deciding, setDeciding] = useState<{ m: Mem; how: 'approve' | 'reject' | 'retire' }>()
  const [widening, setWidening] = useState<{ m: Mem; to: 'workflow' | 'global' }>()
  const n = (s: string) => (counts.data ?? []).filter((x) => x.status === s).length
  const act2 = async () => {
    if (!deciding) return
    const done = { approve: 'Approved. It goes into prompts from now on.', reject: 'Rejected.', retire: 'Forgotten. It no longer goes into prompts.' }[deciding.how]
    if (!(await act(deciding.m.id, () => POST(`/v1/memories/${deciding.m.id}/${deciding.how}`), done))) { m.reload(); counts.reload() } // someone else may have decided it
    setDeciding(undefined)
  }
  const widen = async () => {
    if (!widening) return
    const where = widening.to === 'workflow' ? 'It now applies to the whole workflow.' : 'It now applies to every workflow.'
    const done = widening.m.status === 'approved' ? `${where} It needs approval again before any prompt uses it.` : where
    if (await act(widening.m.id, () => POST(`/v1/memories/${widening.m.id}/widen`, { to: widening.to }), done)) setWidening(undefined)
  }

  const [adding, setAdding] = useState(false)
  const row = (x: Mem) => {
    const wider = canWiden(x) ? [...(x.scope === 'node' ? [{ label: 'Use it in the whole workflow', onSelect: () => setWidening({ m: x, to: 'workflow' as const }) }] : []), { label: 'Use it in every workflow', onSelect: () => setWidening({ m: x, to: 'global' as const }) }] : []
    return (
      <li key={x.id}><div className="ql-row" data-off={x.status === 'retired' || x.status === 'rejected' || undefined}>
        <span className="ql-what"><b>{x.text}</b><span className="small muted">{scopeWords(x)}. <Source m={x} />{x.approvedBy && `, approved by ${x.approvedBy}`}</span></span>
        <span className="ql-num" data-warn={x.status === 'proposed' || undefined}><Standing m={x} /></span>
        <span className="row">
          {x.status === 'proposed' && <><Button size="sm" disabled={!!busy} onClick={() => setDeciding({ m: x, how: 'approve' })}>Approve</Button><Button size="sm" variant="quiet" disabled={!!busy} onClick={() => setDeciding({ m: x, how: 'reject' })}>Reject</Button></>}
          {x.status === 'approved' && <Button size="sm" disabled={!!busy} onClick={() => setDeciding({ m: x, how: 'retire' })}>Forget it</Button>}
          {wider.length > 0 && <Menu label="Use this note in more places" align="end" triggerClass="btn sm quiet" trigger={<Icon name="more" size={16} />} items={wider} />}
          {x.status !== 'retired' && x.status !== 'rejected' && wider.length === 0 && <span className="ql-nomenu" aria-hidden="true" />}
        </span>
      </div></li>
    )
  }

  const list = m.data ?? []
  const groups = new Map<string, Mem[]>()
  for (const x of list) {
    const g = groupOf(x)
    groups.set(g, [...(groups.get(g) ?? []), x])
  }
  const groupNames = [...groups.keys()].sort((a, b) => groupRank(a) - groupRank(b) || a.localeCompare(b))

  const waiting = n('proposed')
  const inUse = n('approved')
  const says = !counts.data ? undefined : !counts.data.length ? 'Notes that go into the prompts of your workflows. Nothing is noted yet.' : `${inUse === 0 ? 'No note is' : `${plural(inUse, 'note')} ${inUse === 1 ? 'is' : 'are'}`} in use.${waiting ? ` ${waiting === 1 ? 'One waits' : `${waiting} wait`} for your approval.` : ''}`
  return (
    <>
      <PageHeader title="Memory" description={says} actions={<Button variant="primary" onClick={() => setAdding(true)}>Add a note</Button>} />
      <div className="op-filters" role="search" aria-label="Filters">
        <Segmented label="Status" value={status} onChange={setStatus} options={[{ value: 'proposed', label: 'Needs approval', count: waiting }, { value: 'approved', label: 'In use', count: inUse }, { value: 'retired', label: 'Forgotten', count: n('retired') + n('rejected') > 0 ? n('retired') : undefined }, { value: 'all', label: 'All' }]} />
        <SearchBox label="Search notes" value={q} onChange={setQ} placeholder="Search the notes" />
        <select aria-label="Where it applies" value={scope} onChange={(e) => setScope(e.target.value)}><option value="">Applies anywhere</option>{Object.entries(SCOPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <select aria-label="Group by" value={group} onChange={(e) => setGroup(e.target.value)}><option value="none">Not grouped</option><option value="workflow">Grouped by workflow</option></select>
      </div>
      <Async state={m} what="notes" rows={4}>{() => list.length === 0 ? (
        q || scope ? <EmptyState title="Nothing matches" action={<Button onClick={() => { setQ(''); setScope('') }}>Clear the search</Button>}>Try other words, or look under another status.</EmptyState>
          : status === 'proposed' ? <EmptyState title="Nothing needs your approval">New notes wait here before any prompt uses them. They come from you, from an answered review, or from the corrections under Quality.</EmptyState>
          : <EmptyState title="Nothing here yet" action={<Button onClick={() => setAdding(true)}>Add a note</Button>}>A good first note: how one customer writes quantities. Once approved, it goes into the prompts it applies to.</EmptyState>
      ) : group === 'workflow' ? (
        groupNames.map((name) => <section key={name} className="col" style={{ gap: 0 }}><h2>{name}</h2><ul className="ql">{groups.get(name)!.map(row)}</ul></section>)
      ) : <ul className="ql">{list.map(row)}</ul>}</Async>
      {adding && <NewNote onClose={() => setAdding(false)} onDone={() => { setAdding(false); setStatus('proposed'); m.reload(); counts.reload() }} />}
      {deciding && (
        <Confirm title={deciding.how === 'approve' ? 'Approve this note?' : deciding.how === 'reject' ? 'Reject this note?' : 'Forget this note?'} confirm={deciding.how === 'approve' ? 'Approve it' : deciding.how === 'reject' ? 'Reject it' : 'Forget it'} danger={deciding.how !== 'approve'} busy={busy === deciding.m.id} onConfirm={act2} onCancel={() => setDeciding(undefined)}>
          <p className="op-wrap">"{deciding.m.text}"</p>
          <p className="small muted">{deciding.how === 'approve' ? `From now on it goes into the prompts here: ${lower(scopeWords(deciding.m))}. You can forget it later.` : deciding.how === 'reject' ? 'It is kept in the list as rejected and never used.' : 'It stops being added to prompts from now on. The note and who approved it stay in the audit log, and runs that already used it keep that in their record.'}</p>
        </Confirm>
      )}
      {widening && (
        <Confirm title={widening.to === 'workflow' ? 'Use this in the whole workflow?' : 'Use this in every workflow?'} confirm="Use it there" busy={busy === widening.m.id} onConfirm={widen} onCancel={() => setWidening(undefined)}>
          <p className="op-wrap">"{widening.m.text}"</p>
          <p className="small muted">
            {widening.to === 'workflow' ? `Now it applies to ${lower(scopeWords(widening.m))}. After this it applies to every step of ${(widening.m.scopeRef ?? '').split('/')[0]}.` : `Now it applies to ${lower(scopeWords(widening.m))}. After this it applies to every workflow in this workspace.`}
            {widening.m.status === 'approved' ? ' It is approved for its current place only, so it goes back for approval and no prompt uses it until someone approves it again.' : ' It still needs your approval before any prompt uses it.'} The change is written to the audit log.
          </p>
        </Confirm>
      )}
    </>
  )
}

function NewNote({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [text, setText] = useState('')
  const [scope, setScope] = useState('global')
  const [ref, setRef] = useState('')
  const [step, setStep] = useState('')
  const { busy, act } = useAct(onDone)
  const wf = useGet<any>(scope === 'node' && ref ? `/v1/workflows/${ref}` : null)
  const scopeRef = scope === 'global' ? undefined : scope === 'node' ? (ref && step ? `${ref}/${step}` : '') : ref
  const ready = !!text.trim() && (scope === 'global' || !!scopeRef)
  const save = () => act('p', () => POST('/v1/memories', { scope, ...(scopeRef ? { scopeRef } : {}), text: text.trim() }), 'Added. No prompt uses it until it is approved.')
  return (
    <Dialog as="form" title="Add a note" description="It waits under Needs approval before any prompt uses it." onClose={onClose} busy={!!busy} onSubmit={() => { if (ready) void save() }}
      footer={<><Button onClick={onClose} disabled={!!busy}>Cancel</Button><Button type="submit" variant="primary" loading={!!busy} disabled={!ready}>Add the note</Button></>}>
      <Field label="What should the workflow know?"><Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} placeholder="This customer writes quantities in packs of 10." /></Field>
      <Field label="Where it applies"><Select value={scope} onChange={(e) => { setScope(e.target.value); setRef(''); setStep('') }}>{Object.entries(SCOPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
      {(scope === 'workflow' || scope === 'node') && <label className="field">Workflow<WorkflowSelect value={ref} onChange={(v) => { setRef(v); setStep('') }} /></label>}
      {scope === 'node' && <Field label="Step"><Select value={step} onChange={(e) => setStep(e.target.value)}><option value="">Pick a step</option>{Object.entries(wf.data?.ir?.nodes ?? {}).map(([id, x]: [string, any]) => <option key={id} value={id}>{x?.title ?? x?.name ?? id}</option>)}</Select></Field>}
      {scope === 'customer' && <Field label="Customer" help="The name as it appears on their runs."><Input type="text" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="acme" /></Field>}
    </Dialog>
  )
}
