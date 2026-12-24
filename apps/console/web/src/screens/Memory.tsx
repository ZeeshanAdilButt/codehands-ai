import { useState } from 'react'
import { POST, useGet } from '../api'
import { PageHead, Spinner } from '../ui'
import { Async, Confirm, EmptyState, Section, Segmented, SearchBox, Tag, WorkflowSelect, ago, exact, learnedFrom, plural, short, useAct } from '../operate-ui'

interface Mem { id: string; scope: 'global' | 'workflow' | 'node' | 'customer'; scopeRef: string | null; text: string; status: 'proposed' | 'approved' | 'rejected' | 'retired'; uses: number; proposedBy: string | null; approvedBy: string | null; sourceRunId: string | null; evidence: { kind: 'correction' | 'label'; runId: string }[] | null; validFrom: string | null; validTo: string | null; createdAt: string | null }

/** Where a memory came from: what it was learned from, the one run a person wrote it from, or nowhere but a person. */
function Source({ m }: { m: Mem }) {
  if (m.evidence?.length) {
    const count = (kind: string) => m.evidence!.filter((e) => e.kind === kind).length
    const runs = [...new Set(m.evidence.map((e) => e.runId))]
    return <>Suggested from {learnedFrom(count('correction'), count('label'))}: {runs.map((r) => <a key={r} className="op-mono" style={{ marginRight: 'var(--s2)' }} href={`#/runs/${r}`}>{short(r)}</a>)}</>
  }
  if (m.sourceRunId) return <>A correction on run <a className="op-mono" href={`#/runs/${m.sourceRunId}`}>{short(m.sourceRunId)}</a></>
  return <>Written by hand</>
}

const SCOPES: Record<string, string> = { global: 'Everywhere', workflow: 'One workflow', node: 'One box', customer: 'One customer' }
const scopeWords = (m: Mem) => (m.scope === 'global' ? 'Every workflow in this workspace' : m.scope === 'workflow' ? `Workflow ${m.scopeRef}` : m.scope === 'node' ? `Box ${m.scopeRef}` : `Customer ${m.scopeRef}`)
const STATUS: Record<string, [string, 'g' | 'w' | 'b' | 'n']> = { proposed: ['Needs your approval', 'w'], approved: ['In use', 'g'], rejected: ['Rejected', 'n'], retired: ['Forgotten', 'n'] }

/** Which heading a memory sits under when the list is grouped by workflow. */
const groupOf = (m: Mem) => (m.scope === 'global' ? 'Everywhere' : m.scope === 'customer' ? 'Customers' : (m.scopeRef ?? '').split('/')[0] || 'Unknown')
const groupRank = (name: string) => (name === 'Everywhere' ? 0 : name === 'Customers' ? 2 : 1)

/** Only a box or workflow memory that is still alive can be shared wider. */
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
    const where = widening.to === 'workflow' ? 'Shared with the whole workflow.' : 'Shared with every workflow.'
    const done = widening.m.status === 'approved' ? `${where} It needs approval again before any prompt uses it.` : where
    if (await act(widening.m.id, () => POST(`/v1/memories/${widening.m.id}/widen`, { to: widening.to }), done)) setWidening(undefined)
  }

  const card = (x: Mem) => (
    <li key={x.id}><div className="op-rowcard">
      <span className="top"><span className="row"><Tag tone={STATUS[x.status][1]}>{STATUS[x.status][0]}</Tag><Tag>{scopeWords(x)}</Tag></span><span className="small muted" title={exact(x.createdAt)}>Proposed {ago(x.createdAt)}</span></span>
      <b className="op-wrap" style={{ fontWeight: 600 }}>{x.text}</b>
      <dl className="op-kv small">
        <dt>Source</dt><dd><Source m={x} />{x.proposedBy ? ` by ${x.proposedBy}` : ''}</dd>
        <dt>Approval</dt><dd>{x.status === 'proposed' ? 'Not approved yet, so no prompt uses it.' : x.status === 'rejected' ? 'Rejected. It was never used.' : `Approved${x.approvedBy ? ` by ${x.approvedBy}` : ''}${x.validFrom ? `, from ${new Date(x.validFrom).toLocaleDateString()}` : ''}${x.validTo ? `. Forgotten on ${new Date(x.validTo).toLocaleDateString()}` : ''}`}</dd>
        <dt>Used</dt><dd>{x.uses === 0 ? 'Not yet' : `${plural(x.uses, 'time')} in prompts`}</dd>
      </dl>
      <span className="row">
        {x.status === 'proposed' && <><button className="sm pri" disabled={!!busy} onClick={() => setDeciding({ m: x, how: 'approve' })}>Approve</button><button className="sm" disabled={!!busy} onClick={() => setDeciding({ m: x, how: 'reject' })}>Reject</button></>}
        {x.status === 'approved' && <button className="sm" disabled={!!busy} onClick={() => setDeciding({ m: x, how: 'retire' })}>Forget it</button>}
        {canWiden(x) && x.scope === 'node' && <button className="sm" disabled={!!busy} onClick={() => setWidening({ m: x, to: 'workflow' })}>Share with the workflow</button>}
        {canWiden(x) && <button className="sm" disabled={!!busy} onClick={() => setWidening({ m: x, to: 'global' })}>Share everywhere</button>}
      </span>
    </div></li>
  )

  const list = m.data ?? []
  const groups = new Map<string, Mem[]>()
  for (const x of list) {
    const g = groupOf(x)
    groups.set(g, [...(groups.get(g) ?? []), x])
  }
  const groupNames = [...groups.keys()].sort((a, b) => groupRank(a) - groupRank(b) || a.localeCompare(b))

  return (
    <>
      <PageHead title="Memory" sub={"Notes added to prompts, such as how one customer writes quantities. Nothing is used until you approve it, and you can forget it any time."} />
      <Section flush id="list" title="Memories" actions={<Segmented label="Status" value={status} onChange={setStatus} options={[{ value: 'proposed', label: 'Needs approval', count: n('proposed') }, { value: 'approved', label: 'In use', count: n('approved') }, { value: 'retired', label: 'Forgotten', count: n('retired') + n('rejected') > 0 ? n('retired') : undefined }, { value: 'all', label: 'All' }]} />}>
        <div className="op-toolbar" style={{ padding: '0 var(--s4)' }}>
          <label className="field grow">Search<SearchBox label="Search memories" value={q} onChange={setQ} placeholder="Words in the note or the name of a customer or workflow" /></label>
          <label className="field">Applies to<select value={scope} onChange={(e) => setScope(e.target.value)}><option value="">Anywhere</option>{Object.entries(SCOPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
          <Segmented label="Group by" value={group} onChange={setGroup} options={[{ value: 'none', label: 'List' }, { value: 'workflow', label: 'By workflow' }]} />
        </div>
        <Async state={m} what="memories" rows={4}>{() => m.data!.length === 0 ? (
          q || scope ? <EmptyState title="Nothing matches" action={<button onClick={() => { setQ(''); setScope('') }}>Clear the search</button>}>Try other words, or look under another status.</EmptyState>
            : status === 'proposed' ? <EmptyState title="Nothing needs your approval">A memory you propose below, write from a reviewed correction, or ask for on the Feedback screen waits here until you approve it.</EmptyState>
            : <EmptyState title="Nothing here yet">Add a note below, for example how one customer writes quantities. Once approved it is added to the prompts it applies to.</EmptyState>
        ) : group === 'workflow' ? (
          <div>
            {groupNames.map((name) => (
              <div key={name}>
                <div className="row" style={{ padding: 'var(--s3) var(--s4) 0' }}><b>{name}</b><span className="small muted">{plural(groups.get(name)!.length, 'memory', 'memories')}</span></div>
                <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>{groups.get(name)!.map(card)}</ul>
              </div>
            ))}
          </div>
        ) : (
          <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
            {m.data!.map(card)}
          </ul>
        )}</Async>
      </Section>
      <Propose onDone={() => (m.reload(), counts.reload())} />
      {deciding && (
        <Confirm title={deciding.how === 'approve' ? 'Approve this memory?' : deciding.how === 'reject' ? 'Reject this memory?' : 'Forget this memory?'} confirm={deciding.how === 'approve' ? 'Approve it' : deciding.how === 'reject' ? 'Reject it' : 'Forget it'} danger={deciding.how !== 'approve'} busy={busy === deciding.m.id} onConfirm={act2} onCancel={() => setDeciding(undefined)}>
          <p className="op-wrap">"{deciding.m.text}"</p>
          <p className="small muted">{deciding.how === 'approve' ? `From now on this is added to the prompts of: ${scopeWords(deciding.m).toLowerCase()}. You can forget it later.` : deciding.how === 'reject' ? 'It is kept in the list as rejected and never used.' : 'It stops being added to prompts from now on. The note and who approved it stay in the audit log, and runs that already used it keep that in their record.'}</p>
        </Confirm>
      )}
      {widening && (
        <Confirm title={widening.to === 'workflow' ? 'Share this with the whole workflow?' : 'Share this everywhere?'} confirm="Share it" busy={busy === widening.m.id} onConfirm={widen} onCancel={() => setWidening(undefined)}>
          <p className="op-wrap">"{widening.m.text}"</p>
          <p className="small muted">
            {widening.to === 'workflow' ? `Now it applies to ${scopeWords(widening.m).toLowerCase()}. After this it applies to every box of the workflow ${(widening.m.scopeRef ?? '').split('/')[0]}.` : `Now it applies to ${scopeWords(widening.m).toLowerCase()}. After this it applies to every workflow in this workspace.`}
            {widening.m.status === 'approved' ? ' It is approved for its current place only, so it goes back for approval and no prompt uses it until someone approves it again.' : ' It still needs your approval before any prompt uses it.'} The change is written to the audit log.
          </p>
        </Confirm>
      )}
    </>
  )
}

function Propose({ onDone }: { onDone: () => void }) {
  const [text, setText] = useState('')
  const [scope, setScope] = useState('global')
  const [ref, setRef] = useState('')
  const [box, setBox] = useState('')
  const { busy, act } = useAct(onDone)
  const wf = useGet<any>(scope === 'node' && ref ? `/v1/workflows/${ref}` : null)
  const scopeRef = scope === 'global' ? undefined : scope === 'node' ? (ref && box ? `${ref}/${box}` : '') : ref
  const lack = !text.trim() ? 'Write the note.' : scope !== 'global' && !scopeRef ? (scope === 'customer' ? 'Name the customer.' : scope === 'node' ? 'Pick the workflow and the box.' : 'Pick the workflow.') : ''
  return (
    <Section id="propose" title="Propose a memory" hint="It waits for your approval before any prompt uses it.">
      <label className="field">The note<textarea rows={2} value={text} onChange={(e) => setText(e.target.value)} placeholder="For example: this customer writes quantities in boxes of 10." /></label>
      <div className="form-grid">
        <label className="field">Applies to<select value={scope} onChange={(e) => { setScope(e.target.value); setRef(''); setBox('') }}>{Object.entries(SCOPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        {(scope === 'workflow' || scope === 'node') && <label className="field">Workflow<WorkflowSelect value={ref} onChange={(v) => { setRef(v); setBox('') }} /></label>}
        {scope === 'node' && <label className="field">Box<select value={box} onChange={(e) => setBox(e.target.value)}><option value="">Pick a box</option>{Object.keys(wf.data?.ir?.nodes ?? {}).map((n) => <option key={n}>{n}</option>)}</select></label>}
        {scope === 'customer' && <label className="field">Customer name, as it appears on runs<input type="text" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="acme" /></label>}
      </div>
      <div className="row"><button className="pri" disabled={!!lack || busy === 'p'} onClick={async () => { if (await act('p', () => POST('/v1/memories', { scope, ...(scopeRef ? { scopeRef } : {}), text: text.trim() }), 'Proposed. It is used only after you approve it.')) setText('') }}>{busy === 'p' ? <Spinner /> : 'Propose it'}</button>{lack && <span className="small muted">{lack}</span>}</div>
    </Section>
  )
}