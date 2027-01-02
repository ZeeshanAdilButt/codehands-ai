import { useMemo } from 'react'
import { go, useGet, when } from '../api'
import { resumeBlueprint, type Resume, type SavedInterview } from '../resume'
import { Button, LinkButton, PageHeader, Select } from '../ui'
import { Async, EmptyState, ErrorState, SearchBox, Skeleton, plural, useNarrow, useQuery } from '../operate-ui'

const SHORT = new Set(['erp', 'crm', 'api', 'hr', 'sql', 'pdf'])
/** The name of a system as a person reads it: "company-register" is shown as "Company register". The value stays the name. */
export const plainName = (name: string) => {
  const words = name.split(/[-_]+/).filter(Boolean).map((w) => (SHORT.has(w.toLowerCase()) ? w.toUpperCase() : w))
  const text = words.join(' ')
  return text ? text[0]!.toUpperCase() + text.slice(1) : name
}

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
  const narrow = useNarrow(900)
  const u = new URLSearchParams()
  if (q) u.set('q', q)
  if (type) u.set('businessType', type)
  const list = useGet<Bp[]>(`/v1/blueprints?${u}`)
  const all = useGet<Bp[]>('/v1/blueprints')
  // refused without an open project, and then nothing was started either
  const saved = useGet<SavedInterview[]>('/api/interviews')
  const types = useMemo(() => [...new Set((all.data ?? []).flatMap((b) => b.businessTypes))].sort(), [all.data])
  const systems = useMemo(() => [...new Set((all.data ?? []).flatMap((b) => b.systems.map((s) => s.name)))].sort(), [all.data])
  const filtered = !!(q || type || needs)
  const shown = (list.data ?? []).filter((b) => !needs || b.systems.some((s) => s.name === needs))
  const picked = shown.find((b) => b.name === Q.get('open')) ?? (narrow ? undefined : shown[0])
  const clear = () => Q.set({ q: '', type: '', needs: '' })
  return (
    <>
      <PageHeader title="Blueprints" description="Workflows that are ready to adapt. Pick the closest one, and Ask AI changes it to fit the business."
        breadcrumbs={narrow && picked ? [{ label: 'All blueprints', href: '#/blueprints' }] : undefined} />
      {!(narrow && picked) && (
        <div className="op-filters" role="search" aria-label="Find a blueprint">
          <SearchBox label="Search blueprints" value={q} onChange={(v) => Q.set({ q: v })} placeholder="Search, for example match invoices to orders" />
          <Select aria-label="Kind of business" value={type} onChange={(e) => Q.set({ type: e.target.value })}><option value="">Any business</option>{types.map((t) => <option key={t}>{t}</option>)}</Select>
          <Select aria-label="Works with" value={needs} onChange={(e) => Q.set({ needs: e.target.value })}><option value="">Any system</option>{systems.map((t) => <option key={t} value={t}>{plainName(t)}</option>)}</Select>
          {filtered && <Button variant="quiet" onClick={clear}>Clear filters</Button>}
        </div>
      )}
      {list.error && !list.data ? <ErrorState what="blueprints" error={list.error} retry={list.reload} /> : !list.data ? <Skeleton rows={6} label="Loading blueprints" /> : shown.length === 0 ? (
        <EmptyState title="No blueprint fits" action={<><Button variant="primary" onClick={() => go('/ask?blueprint=none')}>Describe the work instead</Button><Button onClick={clear}>Clear filters</Button></>}>Try fewer or simpler words. Ask AI can also build a workflow from your description alone.</EmptyState>
      ) : (
        <div className="bp">
          {!(narrow && picked) && (
            <nav className="bp-list" aria-label="Blueprints">
              <p className="sr" role="status">{plural(shown.length, 'blueprint')}{filtered ? ', best fit first' : ''}</p>
              {shown.map((b) => (
                <a key={b.name} href={`#/blueprints?${new URLSearchParams({ ...(q ? { q } : {}), ...(type ? { type } : {}), ...(needs ? { needs } : {}), open: b.name })}`} aria-current={b.name === picked?.name ? 'true' : undefined}>
                  <b>{b.title}</b>
                  {resumeBlueprint(saved.data, b.name) && <span className="small bp-started">{resumeBlueprint(saved.data, b.name)!.state}</span>}
                  <span className="small muted">{b.summary}</span>
                </a>
              ))}
            </nav>
          )}
          {picked && <Detail key={picked.name} b={picked} searched={!!q} resume={resumeBlueprint(saved.data, picked.name)} />}
        </div>
      )}
    </>
  )
}

function Detail({ b, searched, resume }: { b: Bp; searched: boolean; resume?: Resume }) {
  const d = useGet<Bp & { workflow: string }>(`/v1/blueprints/${b.name}`)
  return (
    <section className="bp-one" aria-labelledby="bp-t">
      <div className="card-head"><h2 id="bp-t">{b.title}</h2>{resume
        ? <span className="row" style={{ flexWrap: 'nowrap' }}><LinkButton variant="quiet" href={`#/ask?blueprint=${b.name}`}>Start a new one</LinkButton><LinkButton variant="primary" href={resume.href}>{resume.label}</LinkButton></span>
        : <LinkButton variant="primary" href={`#/ask?blueprint=${b.name}`}>Start from this</LinkButton>}</div>
      {resume && <p className="small muted">You started from this blueprint. {resume.state}, {when(resume.at)}.{resume.ask && <> <a href={resume.ask}>Open the conversation</a></>}</p>}
      <p className="bp-lead">{b.problem}</p>
      <p>{b.summary}</p>
      <dl className="bp-facts">
        <dt>Works with</dt><dd>{b.systems.map((s) => plainName(s.name)).join(', ') || 'No outside system needed'}</dd>
        <dt>Asks a person</dt><dd>{b.peopleInTheLoop.length ? <ul>{b.peopleInTheLoop.map((x) => <li key={x}>{x}</li>)}</ul> : 'Nobody'}</dd>
        <dt>Made for</dt><dd>{b.businessTypes.join(', ')}</dd>
        <dt>Tested on</dt><dd>{plural(b.cases, 'sample case')}</dd>
        {searched && b.why && b.why.length > 0 && <><dt>Fits because of</dt><dd>{b.why.join(', ')}</dd></>}
      </dl>
      <Async state={d} what="the blueprint" rows={3}>{() => (
        <>
          <h3>What Ask AI will ask you</h3>
          <ol className="bp-asks">{d.data!.interview.map((x) => <li key={x}>{x}</li>)}</ol>
          <details><summary>Steps and the workflow file</summary><p className="small muted" style={{ margin: 'var(--s2) 0' }}>Built from {d.data!.componentsUsed.join(', ')}.</p><pre className="json" tabIndex={0}>{d.data!.workflow}</pre></details>
        </>
      )}</Async>
    </section>
  )
}
