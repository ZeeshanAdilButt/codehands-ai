import { useContext, useMemo, useState } from 'react'
import { DEL, POST, download, useGet, Hosted } from '../api'
import { DataTable, PageHead, Spinner, toast, type Column } from '../ui'
import { Async, Code, Confirm, EmptyState, ErrorState, Meter, ScrollTable, Section, Skeleton, StatusPill, Tag, ago, exact, flatten, plural, short, usd, useAct, useQuery } from '../operate-ui'
import { ScoringRules, type Rule } from './ScoringRules'
import { CaseForm, ImportCases, type Case } from './TestCaseDialogs'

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
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const wfs = useGet<any[]>('/v1/workflows')
  const name = Q.get('workflow') || wfs.data?.[0]?.name
  const mx = useGet<Matrix>(name ? `/v1/workflows/${name}/test-matrix` : null)
  const cmp = useGet<BundleCompare[]>(name ? `/v1/workflows/${name}/test-compare` : null)
  const { busy, act } = useAct(mx.reload)
  const [running, setRunning] = useState<Bundle>()
  const [estimate, setEstimate] = useState<string>()
  const [openCase, setOpenCase] = useState<string>()
  const [pickBundle, setPickBundle] = useState<string>()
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
  const latest = summary.find((s) => s.scored > 0)
  const viewBundle = mx.data?.bundles.find((b) => b.id === (pickBundle ?? latest?.b.id)) ?? mx.data?.bundles[0]
  const live = summary.find((s) => s.b.labels.includes('live'))
  const next = summary.find((s) => !s.b.labels.includes('live') && s.rate !== null && (s.b.labels.includes('staging') || s.b.labels.includes('draft') || s.b.labels.includes('canary')))

  const bundleCols: Column<ReturnType<typeof summarise>[number]>[] = [
    { key: 'id', header: 'Deployment', primary: true, cell: (s) => <><button className="op-link" onClick={() => setPickBundle(s.b.id)} aria-label={`Show the results of ${short(s.b.id)}`}><span className="op-mono">{short(s.b.id)}</span></button><div className="small muted" title={exact(s.b.createdAt)}>{ago(s.b.createdAt)}</div></> },
    { key: 'labels', header: 'Labels', cell: (s) => <span className="row">{s.b.labels.length ? s.b.labels.map((l) => <Tag key={l} tone={l === 'live' ? 'g' : undefined}>{l}</Tag>) : <span className="muted small">none</span>}</span> },
    { key: 'rate', header: 'Pass rate', cell: (s) => (s.rate === null ? <span className="muted">Not scored yet</span> : <span className="op-stack"><span className="row"><Meter value={s.ok} max={s.scored} label={`${s.ok} of ${s.scored} cases pass`} tone={s.rate >= 0.9 ? 'g' : s.rate >= 0.6 ? 'w' : 'b'} /><b className="op-num">{Math.round(s.rate * 100)}%</b></span><span className="small muted">{s.ok} of {s.scored} cases{s.scored < (mx.data?.cases.length ?? 0) ? `, ${(mx.data?.cases.length ?? 0) - s.scored} not scored yet` : ''}</span></span>) },
    { key: 'vs', header: 'Against the one before', secondary: true, cell: (s) => (s.older && s.rate !== null ? (s.fixed || s.broke ? <span className="row">{s.fixed > 0 && <Tag tone="g">{plural(s.fixed, 'case')} fixed</Tag>}{s.broke > 0 && <Tag tone="b">{plural(s.broke, 'case')} now failing</Tag>}</span> : <span className="muted small">No change</span>) : <span className="muted small">{s.rate === null ? '' : 'Nothing older to compare'}</span>) },
    { key: 'run', header: '', cell: (s) => <button className="sm" disabled={!mx.data?.cases.length || !!busy} onClick={() => ask(s.b)} title={mx.data?.cases.length ? undefined : 'There are no test cases to replay yet'}>{busy === s.b.id ? <><Spinner /> Scoring</> : s.rate === null ? 'Run now' : 'Run again'}</button> },
  ]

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
    const ok = await act(running.id, async () => POST(`/v1/workflows/${name}/bundles/${running.id}/score`), (r: any) => `Scored ${short(running.id)}: ${r.score === null ? 'no cases' : `${Math.round(r.score * 100)}% on ${plural(r.results.length, 'case')}`}.`)
    if (ok) { setRunning(undefined); setPickBundle(running.id) }
  }

  return (
    <>
      <PageHead title="Tests" sub={"A test case is an input and the output you expect. Mark a run correct, write a case or import a file. Each version is scored on them, so you see a change help or hurt before it goes live."}>
        {wfs.data && wfs.data.length > 0 && <label className="sr" htmlFor="tw">Workflow</label>}
        {wfs.data && wfs.data.length > 0 && <select id="tw" aria-label="Workflow" value={name} onChange={(e) => Q.set({ workflow: e.target.value })} style={{ width: 'auto' }}>{wfs.data.map((w) => <option key={w.name}>{w.name}</option>)}</select>}
      </PageHead>

      {wfs.error && !wfs.data ? <section className="card"><ErrorState what="workflows" error={wfs.error} retry={wfs.reload} /></section> : !wfs.data ? <section className="card"><Skeleton rows={5} /></section> : !name ? <section className="card"><EmptyState title="No workflow yet" action={hosted ? undefined : <a href="#/ask"><button>Ask AI to build one</button></a>}>Tests belong to a workflow. {hosted ? 'Deploy one to this server first.' : 'Build or deploy one first.'}</EmptyState></section> : mx.error && !mx.data ? <section className="card"><ErrorState what="the tests" error={mx.error} retry={mx.reload} /></section> : !mx.data ? <section className="card"><Skeleton rows={7} label="Loading the tests" /></section> : (
        <>
          {live && next && live.rate !== null && next.rate !== null ? (
            <section className="card" aria-label="Before and after">
              <div className="op-ba">
                <BA title="Live now" s={live} />
                <span className="op-ba-arrow" aria-hidden="true">to</span>
                <BA title={`${next.b.labels.filter((l) => l !== 'live')[0] ?? 'Newest'} version`} s={next} />
              </div>
              <p className="op-note" role="status">{next.rate > live.rate ? `The ${next.b.labels[0] ?? 'new'} version passes ${next.ok - live.ok > 0 ? plural(next.ok - live.ok, 'more case') : 'more of the cases'} than the live one.` : next.rate < live.rate ? `The ${next.b.labels[0] ?? 'new'} version passes fewer cases than the live one. Check which ones before moving it live.` : 'Both versions pass the same share of cases.'} <a href={`#/deployments/${name}`}>Open deployments</a></p>
            </section>
          ) : mx.data.bundles.length > 1 && mx.data.cases.length > 0 && <Section><p className="op-note">To see a before and after, score the live deployment and a draft or staging one. Use Run now below.</p></Section>}

          <Section flush id="bundles" title="Pass rate by deployment" hint="Newest first. A case passes when the version reproduces every field you expected, or meets the scoring rule set for it.">
            {mx.data.bundles.length === 0 ? <EmptyState title="Nothing is deployed for this workflow yet">Deploy it from a client folder, then come back to score it.</EmptyState> : (
              <DataTable<ReturnType<typeof summarise>[number]> caption="Deployments and their pass rate" rows={summary} rowKey={(s) => s.b.id} selectedKey={viewBundle?.id} columns={bundleCols} />
            )}
          </Section>

          <Section flush id="cases" title={`Test cases (${mx.data.cases.length})`} hint={viewBundle ? <>Results on deployment <span className="op-mono">{short(viewBundle.id)}</span>{viewBundle.labels.length ? ` (${viewBundle.labels.join(', ')})` : ''}. Pick another row above to see its results.</> : undefined}
            actions={<>
              <button className="sm pri" onClick={() => setAdding(true)}>Add a case</button>
              <button className="sm" disabled={!rules.data || rules.loading || !!rules.error} onClick={() => setScoring(true)}>Scoring rules{rules.data?.rules.length ? ` (${rules.data.rules.length})` : ''}</button>
              <button className="sm" onClick={() => setImporting(true)}>Import</button>
              <button className="sm" disabled={!mx.data.cases.length || !!busy} onClick={() => save('csv')}>Export CSV</button>
              <button className="sm" disabled={!mx.data.cases.length || !!busy} onClick={() => save('json')}>Export JSON</button>
            </>}>
            {mx.data.cases.length === 0 ? <EmptyState title="No test cases yet">Add one from a real run below, write one with Add a case, or import a file. The more kinds of input the cases cover, the more a pass rate means.</EmptyState> : (
              <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
                {mx.data.cases.map((c) => {
                  const r = viewBundle ? mx.data!.results[viewBundle.id]?.[c.id] : undefined
                  const open = openCase === c.id
                  return (
                    <li key={c.id}>
                      <div className="op-rowcard">
                        <span className="top">
                          <span className="row">{r?.status === 'purged' ? <Tag tone="w">Cannot be checked</Tag> : r ? <StatusPill status={passed(r) ? 'finished' : 'failed'} label={passed(r) ? 'Passes' : r.status === 'needs_recording' ? 'Cannot be checked' : r.status && r.status !== 'finished' ? `Ended ${r.status}` : `${Math.round(r.score * 100)}% right`} /> : <Tag>Not scored on this one</Tag>}<b className="op-wrap">{c.name}</b></span>
                          <span className="row">{c.tags.map((t) => <Tag key={t}>{t}</Tag>)}{r && !passed(r) && <button className="sm" aria-expanded={open} onClick={() => setOpenCase(open ? undefined : c.id)}>{open ? 'Hide why' : r.status === 'purged' ? 'Why' : 'Why it failed'}</button>}<button className="sm" aria-label={`Edit ${c.name}`} onClick={() => setEditing(c)}>Edit</button><button className="sm" aria-label={`Delete ${c.name}`} onClick={() => setDeleting(c)}>Delete</button></span>
                        </span>
                        <span className="meta">{c.sourceRunId ? <a href={`#/runs/${c.sourceRunId}`}>From run {short(c.sourceRunId)}</a> : <span title="Written by hand or imported. It is run on its input, with no recorded answers from outside systems or people.">No recording</span>}<span>Added {ago(c.createdAt)}</span>{r?.runId && <a href={`#/runs/${r.runId}`}>The replay</a>}</span>
                        {open && r && <WhyFailed c={c} r={r} rules={rules.data?.rules ?? []} />}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </Section>

          <Section id="model-compare" title="Per-box model cost & score comparison" hint="Compares scored deployments by test score, replay cost, and which model each box used.">
            <Async state={cmp} what="comparison" rows={2}>{() => !cmp.data?.length ? <EmptyState title="No scored deployments yet">Run a test set on a deployment to compare per-box models and costs.</EmptyState> : (
              <ScrollTable label="Per-box model comparison">
                <table className="op-table">
                  <thead><tr><th>Deployment</th><th>Score</th><th>Total cost</th><th>Box</th><th>Models used</th><th>Avg latency</th><th>Box cost</th></tr></thead>
                  <tbody>
                    {cmp.data.flatMap((b) => (b.boxes.length ? b.boxes : [{ nodeId: '—', models: [], runs: 0, avgMs: 0, costUsd: 0, tokensIn: 0, tokensOut: 0 }]).map((box, idx) => (
                      <tr key={`${b.bundleId}:${box.nodeId}`}>
                        <td>{idx === 0 ? <><span className="op-mono">{short(b.bundleId)}</span> {b.labels.map((l) => <Tag key={l}>{l}</Tag>)}</> : ''}</td>
                        <td className="op-num">{idx === 0 && b.score !== null ? `${Math.round(b.score * 100)}%` : ''}</td>
                        <td className="op-num">{idx === 0 ? usd(b.totalCostUsd) : ''}</td>
                        <td><code>{box.nodeId}</code></td>
                        <td>{box.models.length ? box.models.map((m) => <Tag key={m}>{m}</Tag>) : <span className="muted small">none</span>}</td>
                        <td className="op-num">{box.avgMs} ms</td>
                        <td className="op-num">{usd(box.costUsd)}</td>
                      </tr>
                    )))}
                  </tbody>
                </table>
              </ScrollTable>
            )}</Async>
          </Section>

          <AddFromRuns workflow={name} existing={new Set(mx.data.cases.map((c) => c.sourceRunId ?? ''))} onAdded={mx.reload} />
        </>
      )}
      {(adding || editing) && name && <CaseForm workflow={name} edit={editing} sample={mx.data?.cases[0]} onSaved={changed} onClose={() => { setAdding(false); setEditing(undefined) }} />}
      {importing && name && <ImportCases workflow={name} onSaved={changed} onClose={() => setImporting(false)} />}
      {scoring && name && <ScoringRules workflow={name} cases={mx.data?.cases ?? []} rules={rules.data?.rules ?? []} onSaved={() => { rules.reload(); changed() }} onClose={() => setScoring(false)} />}
      {deleting && (
        <Confirm title={`Delete “${deleting.name}”?`} confirm="Delete" danger busy={busy === deleting.id} onConfirm={remove} onCancel={() => setDeleting(undefined)}>
          <p>The case and its results are removed, and each deployment's score is worked out from the cases that are left. This cannot be undone.</p>
        </Confirm>
      )}
      {running && (
        <Confirm title={`Score ${short(running.id)} on ${plural(mx.data?.cases.length ?? 0, 'case')}?`} confirm="Run now" busy={busy === running.id} onConfirm={run} onCancel={() => setRunning(undefined)}>
          <p>Every test case is replayed on this deployment. Outside systems answer from the recorded run, so nothing is written anywhere. A model that is not a stand-in is called for real.</p>
          {unrecorded > 0 && <p>{plural(unrecorded, 'case')} {unrecorded === 1 ? 'has' : 'have'} no recording, so every model box there calls its model. A case that needs any other outside answer, or a person, does not pass.</p>}
          {rules.data?.rules.some((r) => r.type === 'judge') && <p>A judge rule can add model calls, which this estimate does not include.</p>}
          <p className="small muted">{estimate ? `Estimated cost: ${estimate}.` : 'Working out the cost.'} The pass rate and score are saved on the deployment.</p>
        </Confirm>
      )}
    </>
  )
}

function BA({ title, s }: { title: string; s: ReturnType<typeof summarise>[number] }) {
  return (
    <div className="op-ba-side">
      <span className="small muted">{title}</span>
      <b className="op-ba-n">{s.rate === null ? 'Not scored' : `${Math.round(s.rate * 100)}%`}</b>
      <Meter value={s.ok} max={Math.max(1, s.scored)} label={`${title}: ${s.ok} of ${s.scored} cases pass`} tone={(s.rate ?? 0) >= 0.9 ? 'g' : (s.rate ?? 0) >= 0.6 ? 'w' : 'b'} />
      <span className="small muted">{s.ok} of {s.scored} cases pass · <span className="op-mono">{short(s.b.id)}</span></span>
    </div>
  )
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
function WhyFailed({ c, r, rules }: { c: Case; r: Result; rules: Rule[] }) {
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
      {(r.status === 'needs_recording' || r.status === 'purged') && <div className="notice bad" role="alert">{r.misses[0]}</div>}
      {r.status && !['finished', 'needs_recording', 'purged'].includes(r.status) && <div className="notice bad" role="alert">The replay ended {r.status}{out.data?.run.error ? `: ${out.data.run.error}` : ''}. {r.recorded && r.misses[0] && r.misses[0] !== 'replay did not finish' ? r.misses[0] : ''}</div>}
      {rows.length > 0 && r.status === 'finished' && (
        <ScrollTable label="Fields that differ">
          <table className="op-table"><thead><tr><th>Field</th><th>You expected</th><th>The replay gave</th><th>Why it is a miss</th></tr></thead><tbody>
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
  const runs = useGet<{ items: { id: string; customer: string | null; createdAt: string; trigger: string | null; costUsd: number }[] }>(`/v1/run-list?workflow=${encodeURIComponent(workflow)}&status=finished&mode=live,test&limit=12`)
  const { busy, act } = useAct(onAdded)
  const cands = (runs.data?.items ?? []).filter((r) => !existing.has(r.id))
  return (
    <Section flush id="add" title="Add a case from a real run" hint="Choose a run you have checked and that came out right. Its input and result become the case.">
      <Async state={runs} what="recent runs" rows={3}>{() => cands.length === 0 ? <EmptyState title="No finished run to add">{runs.data?.items.length ? 'Every recent finished run is already a test case.' : 'Finished runs of this workflow show up here. Run a sample from the client folder to get one.'}</EmptyState> : (
        <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
          {cands.map((r) => (
            <li key={r.id}><div className="op-rowcard"><span className="top"><span className="row"><a className="op-mono op-link" href={`#/runs/${r.id}`}>{short(r.id)}</a><span className="small muted">{r.customer ?? 'No customer'} · {r.trigger ?? 'unknown'} · {ago(r.createdAt)}</span></span><button className="sm" disabled={!!busy} onClick={() => act(r.id, () => POST(`/v1/runs/${r.id}/mark-correct`, { name: `${workflow} ${short(r.id)}` }), 'Added as a test case.')}>{busy === r.id ? <Spinner /> : 'Add as a test case'}</button></span></div></li>
          ))}
        </ul>
      )}</Async>
    </Section>
  )
}

void toast
