import { useMemo, useState } from 'react'
import { go, useGet } from '../api'
import { PageHead } from '../ui'
import { Async, EmptyState, ErrorState, SearchBox, Skeleton, Tag, plural, useQuery } from '../operate-ui'

interface Bp {
  name: string; title: string; summary: string; problem: string; businessTypes: string[]; tags: string[]; componentsUsed: string[]
  systems: { name: string }[]; peopleInTheLoop: string[]; interview: string[]; cases: number; score?: number; why?: string[]
}

// ---- Blueprints ---------------------------------------------------------------------------------------------

export function Blueprints() {
  const Q = useQuery()
  const q = Q.get('q')
  const type = Q.get('type')
  const needs = Q.get('needs')
  const [open, setOpen] = useState<string>()
  const u = new URLSearchParams()
  if (q) u.set('q', q)
  if (type) u.set('businessType', type)
  const list = useGet<Bp[]>(`/v1/blueprints?${u}`)
  const all = useGet<Bp[]>('/v1/blueprints')
  const types = useMemo(() => [...new Set((all.data ?? []).flatMap((b) => b.businessTypes))].sort(), [all.data])
  const systems = useMemo(() => [...new Set((all.data ?? []).flatMap((b) => b.systems.map((s) => s.name)))].sort(), [all.data])
  const filtered = !!(q || type || needs)
  const shown = (list.data ?? []).filter((b) => !needs || b.systems.some((s) => s.name === needs))
  return (
    <>
      <PageHead title="Blueprints" sub={"Ready-made workflows for common businesses, tested on sample data. Ask AI starts from the closest one so you tune a working process instead of describing one from nothing."} />
      <section className="card op-toolbar" aria-label="Find a blueprint">
        <label className="field grow">Search in plain words<SearchBox label="Search blueprints" value={q} onChange={(v) => Q.set({ q: v })} placeholder="for example: match invoices to purchase orders" /></label>
        <label className="field">Kind of business<select value={type} onChange={(e) => Q.set({ type: e.target.value })}><option value="">Any</option>{types.map((t) => <option key={t}>{t}</option>)}</select></label>
        <label className="field">Works with<select value={needs} onChange={(e) => Q.set({ needs: e.target.value })}><option value="">Any system</option>{systems.map((t) => <option key={t}>{t}</option>)}</select></label>
        {filtered && <button className="sm" onClick={() => Q.set({ q: '', type: '', needs: '' })}>Clear</button>}
      </section>
      {list.error && !list.data ? <section className="card"><ErrorState what="blueprints" error={list.error} retry={list.reload} /></section> : !list.data ? <section className="card"><Skeleton rows={6} label="Loading blueprints" /></section> : shown.length === 0 ? (
        <section className="card"><EmptyState title="No blueprint fits" action={<><button onClick={() => Q.set({ q: '', type: '', needs: '' })}>Clear the search</button><button className="pri" onClick={() => go('/ask?blueprint=none')}>Start Ask AI from nothing</button></>}>Try fewer or simpler words, or another kind of business. Ask AI can also start with no blueprint and build the workflow from your description.</EmptyState></section>
      ) : (
        <>
          <p className="small muted" role="status">{plural(shown.length, 'blueprint')}{filtered ? ', best fit first' : ''}.</p>
          <div className="cards">
            {shown.map((b) => (
              <section key={b.name} className="card bp-card" aria-labelledby={`bp-${b.name}`}>
                <div className="card-head"><h2 id={`bp-${b.name}`}>{b.title}</h2>{q && b.score && b.score > 0 ? <Tag tone="g">Fits your search</Tag> : null}</div>
                <p>{b.summary}</p>
                <p className="small muted"><b>Solves:</b> {b.problem}</p>
                <div className="row">{b.businessTypes.map((t) => <button key={t} className="sm op-tagbtn" onClick={() => Q.set({ type: t })} aria-label={`Show blueprints for ${t}`}>{t}</button>)}</div>
                <dl className="op-kv small">
                  <dt>Systems</dt><dd>{b.systems.map((s) => s.name).join(', ') || 'None needed'}</dd>
                  <dt>Asks a person</dt><dd>{b.peopleInTheLoop.join('; ') || 'Nobody'}</dd>
                  <dt>Tested on</dt><dd>{plural(b.cases, 'sample case')}</dd>
                </dl>
                {q && b.why && b.why.length > 0 && <p className="small muted">Matched on: {b.why.join(', ')}</p>}
                <div className="row">
                  <button className="pri" onClick={() => go(`/ask?blueprint=${b.name}`)}>Start Ask AI from this</button>
                  <button aria-expanded={open === b.name} onClick={() => setOpen(open === b.name ? undefined : b.name)}>{open === b.name ? 'Hide details' : 'See how it works'}</button>
                </div>
                {open === b.name && <Detail name={b.name} />}
              </section>
            ))}
          </div>
        </>
      )}
    </>
  )
}

function Detail({ name }: { name: string }) {
  const d = useGet<Bp & { workflow: string }>(`/v1/blueprints/${name}`)
  return (
    <Async state={d} what="the blueprint" rows={3}>{() => (
      <div className="col">
        <div><h3>The boxes it uses</h3><div className="row" style={{ marginTop: 'var(--s1)' }}>{d.data!.componentsUsed.map((c) => <Tag key={c}>{c}</Tag>)}</div></div>
        <div><h3>Questions Ask AI will ask you</h3><ul className="small" style={{ margin: 'var(--s1) 0 0', paddingLeft: 'var(--s4)' }}>{d.data!.interview.map((x) => <li key={x}>{x}</li>)}</ul></div>
        <details><summary className="small">The workflow file</summary><pre className="json" tabIndex={0}>{d.data!.workflow}</pre></details>
      </div>
    )}</Async>
  )
}
