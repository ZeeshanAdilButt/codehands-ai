import { Fragment, useContext, useMemo, useState } from 'react'
import { DEL, POST, download, useGet, Hosted } from '../api'
import { Button, DataTable, Icon, IconButton, LinkButton, Menu, PageHeader, Select, Spinner } from '../ui'
import { Async, Code, Confirm, EmptyState, ErrorState, ScrollTable, Section, Skeleton, Tag, ago, dur, exact, flatten, plural, usd, useAct, useQuery, useStepNames, verOf } from '../operate-ui'
import { ScoringRules, type Rule } from './ScoringRules'
import { CaseForm, ImportCases, type Case } from './TestCaseDialogs'
import { useWorkflowNames } from '../workflow-names'

interface Bundle { id: string; createdAt: string; testScore: number | null; codeRef: string | null; labels: string[] }
interface Result { score: number; misses: string[]; reasons?: Record<string, string>; status: string | null; recorded: boolean; runId: string | null; at: string }
interface Matrix { cases: Case[]; bundles: Bundle[]; results: Record<string, Record<string, Result>> }
interface BundleCompare {
  bundleId: string
  labels: string[]
  score: number | null
  cases: number
  totalCostUsd: number
  totalTokensIn: number
  totalTokensOut: number
  boxes: { nodeId: string; models: string[]; runs: number; avgMs: number; costUsd: number; tokensIn: number; tokensOut: number }[]
}

const passed = (r?: Result) => !!r && r.score >= 0.999

/** Cases passed out of cases scored on a bundle, and how that compares with the next older bundle that was scored. */
function summarise(m: Matrix) {
  const rows = m.bundles.map((b) => {
    const rs = m.results[b.id] ?? {}
    const scored = m.cases.filter((c) => rs[c.id] && rs[c.id].status !== 'purged')
    const ok = scored.filter((c) => passed(rs[c.id]))
    return { b, scored: scored.length, ok: ok.length, rate: scored.length ? ok.length / scored.length : null, mean: b.testScore }
  })
  return rows.map((r, i) => {
    const older = rows.slice(i + 1).find((x) => x.scored > 0)
    let fixed = 0
    let broke = 0
    if (older && r.scored) for (const c of m.cases) {
      const now = m.results[r.b.id]?.[c.id]
      const was = m.results[older.b.id]?.[c.id]
      if (now && was && now.status !== 'purged' && was.status !== 'purged') { if (passed(now) && !passed(was)) fixed++; if (!passed(now) && passed(was)) broke++ }
    }
    return { ...r, older: older?.b, fixed, broke }
  })
}

export function Tests() {
  const { nameOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const wfs = useGet<any[]>('/v1/workflows')
  const name = Q.get('workflow') || wfs.data?.[0]?.name
  const mx = useGet<Matrix>(name ? `/v1/workflows/${name}/test-matrix` : null)
  const cmp = useGet<BundleCompare[]>(name ? `/v1/workflows/${name}/test-compare` : null)
  const { busy, act } = useAct(mx.reload)
  const [running, setRunning] = useState<Bundle>()
  const [estimate, setEstimate] = useState<string>()
  /** The result that is looked into: a case on a version. */
  const [open, setOpen] = useState<{ c: string; b: string }>()
  const [allVersions, setAllVersions] = useState(false)
  // the matrix holds the newest versions only, so the numbers come from the full list, as on Deployments
  const every = useGet<{ bundles: { id: string }[] }>(name ? `/v1/workflows/${name}/deployments` : null)
  const ver = (id: string) => verOf(every.data?.bundles ?? mx.data?.bundles ?? [], id)
  const steps = useStepNames([name])
  const [adding, setAdding] = useState(false)
  const [importing, setImporting] = useState(false)
  const [editing, setEditing] = useState<Case>()
  const [deleting, setDeleting] = useState<Case>()
  const rules = useGet<{ rules: Rule[] }>(name ? `/v1/workflows/${name}/test-rules` : null)
  const [scoring, setScoring] = useState(false)
  const changed = () => { mx.reload(); cmp.reload() }
  const remove = async () => {
    if (!deleting) return
    if (await act(deleting.id, () => DEL(`/v1/tests/${deleting.id}`), 'Test case deleted.')) { setDeleting(undefined); cmp.reload() }
  }
  const save = (format: 'csv' | 'json') => act(format, () => download(`/v1/workflows/${name}/tests/export?format=${format}`, `${name}-test-cases.${format}`))
  const unrecorded = mx.data?.cases.filter((c) => !c.sourceRunId).length ?? 0

  const summary = useMemo(() => (mx.data ? summarise(mx.data) : []), [mx.data])
  const live = summary.find((s) => s.b.labels.includes('live'))
  const next = summary.find((s) => !s.b.labels.includes('live') && s.rate !== null && (s.b.labels.includes('staging') || s.b.labels.includes('draft') || s.b.labels.includes('canary')))

  // the newest four, and always the live one
  const cols = allVersions ? summary : summary.filter((s, i) => i < 4 || s.b.labels.includes('live'))
  const cases = mx.data?.cases ?? []
  const says = !mx.data ? undefined
    : !cases.length ? 'No cases yet, so nothing tells you whether a change helps or hurts.'
    : !live || live.rate === null ? `${plural(cases.length, 'case')}. ${live ? 'The live version has not been tested on them.' : 'No version is live.'}`
    : `${ver(live.b.id)} is live and passes ${live.ok} of ${live.scored}.${next && next.rate !== null ? ` ${ver(next.b.id)}, in ${next.b.labels.filter((l) => l !== 'live')[0]}, passes ${next.ok} of ${next.scored}${next.rate < live.rate! ? ', fewer than live' : next.rate > live.rate! ? ', more than live' : ''}.` : ''}`

  const ask = async (b: Bundle) => {
    setEstimate(undefined)
    setRunning(b)
    try {
      const e = await POST(`/v1/workflows/${name}/cost-estimate`, {})
      setEstimate(e.note ? `${usd(e.perRunUsd * (mx.data?.cases.length ?? 0))}. ${e.note}` : `about ${usd(e.perRunUsd * (mx.data?.cases.length ?? 0))} from what the recorded runs cost`)
    } catch (e) {
      setEstimate(mx.data?.cases.every((c) => !c.sourceRunId) ? 'There is no estimate, because no case has a recorded run' : 'The cost could not be estimated from the recorded runs')
    }
  }
  const run = async () => {
    if (!running) return
    const ok = await act(running.id, async () => POST(`/v1/workflows/${name}/bundles/${running.id}/score`), (r: any) => `${ver(running.id)}: ${r.score === null ? 'no cases to test' : `${Math.round(r.score * 100)}% right on ${plural(r.results.length, 'case')}`}.`)
    if (ok) { setRunning(undefined); cmp.reload() }
  }

  return (
    <>
      <PageHeader title="Tests" description={says ?? null} actions={wfs.data && wfs.data.length > 0 && <>
        <Select aria-label="Workflow" value={name} onChange={(e) => { setOpen(undefined); Q.set({ workflow: e.target.value }) }} style={{ width: 'auto' }}>{wfs.data.map((w) => <option key={w.name} value={w.name}>{nameOf(w.name)}</option>)}</Select>
        {mx.data && <Button variant="primary" onClick={() => setAdding(true)}>Add a case</Button>}
      </>} />

      {wfs.error && !wfs.data ? <section className="card"><ErrorState what="workflows" error={wfs.error} retry={wfs.reload} /></section> : !wfs.data ? <section className="card"><Skeleton rows={5} /></section> : !name ? <section className="card"><EmptyState title="No workflow yet" action={hosted ? undefined : <a href="#/ask"><button>Ask AI to build one</button></a>}>Tests belong to a workflow. {hosted ? 'Deploy one to this server first.' : 'Build or deploy one first.'}</EmptyState></section> : mx.error && !mx.data ? <section className="card"><ErrorState what="the tests" error={mx.error} retry={mx.reload} /></section> : !mx.data ? <section className="card"><Skeleton rows={7} label="Loading the tests" /></section> : (
        <>
          <section className="col" aria-labelledby="cases">
            <div className="card-head">
              <h2 id="cases">Cases by version</h2>
              <div className="row">
                {summary.length > cols.length || allVersions ? <Button size="sm" variant="quiet" onClick={() => setAllVersions(!allVersions)}>{allVersions ? 'Newest versions only' : `Show all ${summary.length} versions`}</Button> : null}
                <Button size="sm" variant="quiet" disabled={!rules.data || rules.loading || !!rules.error} onClick={() => setScoring(true)}>Scoring rules{rules.data?.rules.length ? ` (${rules.data.rules.length})` : ''}</Button>
                <Button size="sm" variant="quiet" onClick={() => setImporting(true)}>Import</Button>
                <Menu label="Export the cases" align="end" triggerClass="btn sm quiet" trigger={<>Export</>} items={[{ label: 'Export CSV', disabled: !cases.length || !!busy, onSelect: () => void save('csv') }, { label: 'Export JSON', disabled: !cases.length || !!busy, onSelect: () => void save('json') }]} />
              </div>
            </div>
            {!cases.length ? <EmptyState title="No cases yet" action={<Button variant="primary" onClick={() => setAdding(true)}>Add a case</Button>}>A case is an input and the answer you expect. Every version is tried on all of them, so you see what a change breaks before it goes live. The quickest start is a real run that came out right, below.</EmptyState>
            : !mx.data.bundles.length ? <EmptyState title="Nothing is deployed for this workflow yet">Deploy it, then come back to try it on your cases.</EmptyState> : (
              <ScrollTable label="Cases by version">
                <table className="tm">
                  <thead>
                    <tr>
                      <th scope="col" className="tm-case">{plural(cases.length, 'case')}</th>
                      {cols.map((s) => (
                        <th key={s.b.id} scope="col" data-live={s.b.labels.includes('live')}>
                          <b>{ver(s.b.id)}</b>
                          <span className="small muted" title={exact(s.b.createdAt)}>{s.b.labels.length ? s.b.labels.join(', ') : ago(s.b.createdAt)}</span>
                        </th>
                      ))}
                      <th aria-hidden="true" />
                    </tr>
                  </thead>
                  <tbody>
                    {cases.map((c) => (
                      <Fragment key={c.id}>
                        <tr>
                          <th scope="row" className="tm-case"><span>{c.name}</span><span className="small muted">{[c.tags.join(', '), !c.sourceRunId && 'no recording'].filter(Boolean).join(', ')}{c.sourceRunId && <>{c.tags.length > 0 && ', '}<a href={`#/runs/${c.sourceRunId}`}>from a run</a></>}</span></th>
                          {cols.map((s) => <td key={s.b.id} data-live={s.b.labels.includes('live')}><Outcome r={mx.data!.results[s.b.id]?.[c.id]} what={`${c.name} on ${ver(s.b.id)}`} open={open?.c === c.id && open.b === s.b.id} toggle={() => setOpen(open?.c === c.id && open.b === s.b.id ? undefined : { c: c.id, b: s.b.id })} /></td>)}
                          <td className="tm-act"><IconButton icon="pencil" size="sm" label={`Edit ${c.name}`} onClick={() => setEditing(c)} /><IconButton icon="trash" size="sm" label={`Delete ${c.name}`} onClick={() => setDeleting(c)} /></td>
                        </tr>
                        {open?.c === c.id && mx.data!.results[open.b]?.[c.id] && <tr className="tm-why"><td colSpan={cols.length + 2}><WhyFailed key={open.b} c={c} r={mx.data!.results[open.b][c.id]} on={ver(open.b)} rules={rules.data?.rules ?? []} /></td></tr>}
                      </Fragment>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <th scope="row" className="tm-case">Passes</th>
                      {cols.map((s) => (
                        <td key={s.b.id} data-live={s.b.labels.includes('live')}>
                          <b className="op-num">{s.rate === null ? 'Not tested' : `${s.ok} of ${s.scored}`}</b>
                          {s.older && s.rate !== null && (s.fixed > 0 || s.broke > 0) && <span className="small muted">{[s.fixed > 0 && `${s.fixed} fixed`, s.broke > 0 && `${s.broke} broken`].filter(Boolean).join(', ')}</span>}
                          <Button size="sm" loading={busy === s.b.id} disabled={!!busy} onClick={() => ask(s.b)} aria-label={`${s.rate === null ? 'Run now' : 'Run again'} on ${ver(s.b.id)}`}>{s.rate === null ? 'Run now' : 'Run again'}</Button>
                        </td>
                      ))}
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </ScrollTable>
            )}
          </section>

          {cmp.data && cmp.data.length > 0 && (
            <Section id="model-compare" title="What each version costs" hint="Time and money of every step, over the runs of these cases.">
              <ScrollTable label="Models, time and cost of every step">
                <table className="op-table">
                  <thead><tr><th>Step</th><th>Model</th><th className="r">Time</th><th className="r">Cost</th></tr></thead>
                  <tbody>
                    {cmp.data.map((b) => (
                      <Fragment key={b.bundleId}>
                        <tr className="tm-group"><th scope="rowgroup" colSpan={3}>{ver(b.bundleId)}<span className="small muted">{[...b.labels, b.score !== null && `${Math.round(b.score * 100)}% right on average`].filter(Boolean).map((x) => `, ${x}`).join('')}</span></th><td className="r op-num">{usd(b.totalCostUsd)}</td></tr>
                        {b.boxes.filter((x) => x.models.length > 0).map((x) => (
                          <tr key={x.nodeId}><td className="tm-step">{steps(name, x.nodeId)}</td><td className="muted">{x.models.join(', ')}</td><td className="r op-num">{dur(x.avgMs)}</td><td className="r op-num">{usd(x.costUsd)}</td></tr>
                        ))}
                      </Fragment>
                    ))}
                  </tbody>
                </table>
              </ScrollTable>
            </Section>
          )}

          <AddFromRuns workflow={name} existing={new Set(mx.data.cases.map((c) => c.sourceRunId ?? ''))} onAdded={mx.reload} />
        </>
      )}
      {(adding || editing) && name && <CaseForm workflow={name} edit={editing} sample={mx.data?.cases[0]} onSaved={changed} onClose={() => { setAdding(false); setEditing(undefined) }} />}
      {importing && name && <ImportCases workflow={name} onSaved={changed} onClose={() => setImporting(false)} />}
      {scoring && name && <ScoringRules workflow={name} cases={mx.data?.cases ?? []} rules={rules.data?.rules ?? []} onSaved={() => { rules.reload(); changed() }} onClose={() => setScoring(false)} />}
      {deleting && (
        <Confirm title={`Delete “${deleting.name}”?`} confirm="Delete" danger busy={busy === deleting.id} onConfirm={remove} onCancel={() => setDeleting(undefined)}>
          <p>The case and its results are removed, and each version's score is worked out from the cases that are left. This cannot be undone.</p>
        </Confirm>
      )}
      {running && (
        <Confirm title={`Try ${ver(running.id)} on ${plural(mx.data?.cases.length ?? 0, 'case')}?`} confirm="Run now" busy={busy === running.id} onConfirm={run} onCancel={() => setRunning(undefined)}>
          <p>Every case is run again on this version. Outside systems answer from the recorded run, so nothing is written anywhere. A model that is not a stand-in is called for real.</p>
          {unrecorded > 0 && <p>{plural(unrecorded, 'case')} {unrecorded === 1 ? 'has' : 'have'} no recording, so every step there calls its model. A case that needs any other outside answer, or a person, does not pass.</p>}
          {rules.data?.rules.some((r) => r.type === 'judge') && <p>A judge rule can add model calls, which this estimate does not include.</p>}
          <p className="small muted">{estimate ? `Estimated cost: ${estimate}.` : 'Working out the cost.'} The result is saved with the version.</p>
        </Confirm>
      )}
    </>
  )
}

/** One case on one version: a quiet mark that opens the run when it passed, a red one that opens the reason when it did not. */
function Outcome({ r, what, open, toggle }: { r?: Result; what: string; open: boolean; toggle: () => void }) {
  if (!r) return <span className="tm-none">Not tested</span>
  if (passed(r)) return r.runId ? <a className="tm-ok" href={`#/runs/${r.runId}`} aria-label={`${what} passes. Open the run`}><Icon name="check" size={14} />Passes</a> : <span className="tm-ok"><Icon name="check" size={14} />Passes</span>
  const word = r.status === 'purged' || r.status === 'needs_recording' ? 'Cannot check' : r.status && r.status !== 'finished' ? 'Did not finish' : `${Math.round(r.score * 100)}% right`
  return <button type="button" className="tm-fail" data-soft={r.status === 'purged' || r.status === 'needs_recording'} aria-expanded={open} aria-label={`${what}: ${word}. Why`} onClick={toggle}>{word}<Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} /></button>
}

/** The value at a path such as `nodes.read.lines[0].sku`, or how long a list is for `...lines.length`. */
const valueAt = (v: unknown, path: string): unknown => (path.match(/[^.[\]]+/g) ?? []).reduce((cur: any, seg) => cur?.[seg], v)

/** A value in a table cell. A long one (a list, a whole item) is cut short and opens on request. */
function Value({ v }: { v: unknown }) {
  if (v === undefined) return <span className="muted">nothing</span>
  const s = JSON.stringify(v)
  return s.length <= 160 ? <>{s}</> : <details><summary className="small">{s.slice(0, 120)}...</summary><Code value={v} label="The whole value" max={200} /></details>
}

/** For a case that did not pass: each field it got wrong, what was expected, what the replay produced and why that is a miss. */
function WhyFailed({ c, r, on, rules }: { c: Case; r: Result; on: string; rules: Rule[] }) {
  const out = useGet<any>(r.runId ? `/v1/runs/${r.runId}` : null)
  const rows = r.misses.map((m) => {
    // in a list taken in any order there is no "item at the same place", so the whole list is what the replay gave
    const list = /^(.*)\[\d+\]$/.exec(m)?.[1]
    const anyOrder = list !== undefined && rules.some((x) => x.type === 'unordered' && x.path === list.replace(/\[\d+\]/g, '[*]'))
    const read = (v: unknown, path: string) => valueAt(v, path) ?? flatten(v)[path] // a key may itself hold a dot, as a file name does
    return { path: m, expected: read(c.expected, m), got: read(out.data?.run.output, anyOrder ? list! : m), why: r.reasons?.[m] ?? 'Not exactly the same' }
  })
  return (
    <div className="col" role="region" aria-label={`Why ${c.name} failed`}>
      <p className="row" style={{ justifyContent: 'space-between' }}><b>{c.name} on {on}</b>{r.runId && <a className="small" href={`#/runs/${r.runId}`}>Open the run</a>}</p>
      {(r.status === 'needs_recording' || r.status === 'purged') && <div className="notice bad" role="alert">{r.misses[0]}</div>}
      {r.status && !['finished', 'needs_recording', 'purged'].includes(r.status) && <div className="notice bad" role="alert">The run ended {r.status}{out.data?.run.error ? `: ${out.data.run.error}` : ''}. {r.recorded && r.misses[0] && r.misses[0] !== 'replay did not finish' ? r.misses[0] : ''}</div>}
      {rows.length > 0 && r.status === 'finished' && (
        <ScrollTable label="Fields that differ">
          <table className="op-table"><thead><tr><th>Field</th><th>You expected</th><th>It gave</th><th>Why that is wrong</th></tr></thead><tbody>
            {rows.map((x) => <tr key={x.path}><td><code>{x.path}</code></td><td className="op-wrap"><Value v={x.expected} /></td><td className="op-wrap">{out.data ? <Value v={x.got} /> : <Spinner />}</td><td className="op-wrap" style={{ minWidth: 220 }}>{x.why}</td></tr>)}
          </tbody></table>
        </ScrollTable>
      )}
      <details><summary className="small">The input of this case</summary><Code value={c.input ?? null} label="Input" max={200} /></details>
    </div>
  )
}

/** One click adds a finished run of this workflow as a test case. */
function AddFromRuns({ workflow, existing, onAdded }: { workflow: string; existing: Set<string>; onAdded: () => void }) {
  const runs = useGet<{ items: { id: string; about: string | null; customer: string | null; createdAt: string; trigger: string | null }[] }>(`/v1/run-list?workflow=${encodeURIComponent(workflow)}&status=finished&mode=live,test&limit=12`)
  const { busy, act } = useAct(onAdded)
  const [all, setAll] = useState(false)
  const cands = (runs.data?.items ?? []).filter((r) => !existing.has(r.id))
  const add = (r: { id: string; about: string | null; createdAt: string }) => act(r.id, () => POST(`/v1/runs/${r.id}/mark-correct`, { name: r.about?.trim() || `${workflow}, ${exact(r.createdAt)}` }), 'Added as a test case.')
  return (
    <Section flush id="add" title="Make a case from a real run" hint="Pick one you have checked and that came out right. Its input and its result become the case.">
      <Async state={runs} what="recent runs" rows={3}>{() => cands.length === 0 ? <EmptyState title="No finished run to add">{runs.data?.items.length ? 'Every recent finished run is already a case.' : 'Finished runs of this workflow show here.'}</EmptyState> : (
        <>
          <DataTable caption="Runs that can become a case" rows={all ? cands : cands.slice(0, 5)} rowKey={(r) => r.id} columns={[
            { key: 'about', header: 'Run', primary: true, cell: (r) => <a href={`#/runs/${r.id}`}>{r.about ?? 'Open the run'}</a> },
            { key: 'who', header: 'Customer', cell: (r) => r.customer ?? <span className="muted">None</span> },
            { key: 'when', header: 'Started', cell: (r) => <span className="muted" title={exact(r.createdAt)}>{ago(r.createdAt)}</span> },
            { key: 'add', header: '', align: 'right', cell: (r) => <Button size="sm" loading={busy === r.id} disabled={!!busy} onClick={() => void add(r)} aria-label={`Make a case from ${r.about ?? 'this run'}`}>Make a case</Button> },
          ]} />
          {cands.length > 5 && <div><Button size="sm" variant="quiet" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show ${cands.length - 5} more`}</Button></div>}
        </>
      )}</Async>
    </Section>
  )
}
