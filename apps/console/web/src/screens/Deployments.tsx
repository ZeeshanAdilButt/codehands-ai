import { useContext, useMemo, useState } from 'react'
import { POST, useGet, Hosted } from '../api'
import { DataTable, PageHead, type Column } from '../ui'
import { RunTest } from '../RunTest'
import { ImportWorkflow } from '../ServerMove'
import { PracticeNotice } from '../PracticeNotice'
import { answerName } from '../RunWith'
import { StarterList, toggleStarter, useStarters } from '../StarterList'
import { scoreGate, tally } from '../score-gate'
import { Async, Confirm, EmptyState, ErrorState, Meter, ScrollTable, RunStrip, Section, Skeleton, Tag, TextDiff, ago, dur, exact, num, pct, plural, short, statusLabel, usd, useAct, useQuery, verOf } from '../operate-ui'
import { useWorkflowNames } from '../workflow-names'
import { liveWords, type WaitingAssistant } from '../assistants'

interface Bundle { id: string; createdAt: string; createdBy: string | null; codeRef: string | null; testScore: number | null; labels: string[]; promptVersions: Record<string, string> }
interface Dep { labels: Record<string, { bundleId: string; splitPercent?: number }>; bundles: Bundle[]; history: { label: string; bundle_id: string | null; previous_bundle_id: string | null; by: string | null; at: string; kind: string }[] }
interface Compare {
  from: { id: string; testScore: number | null }; to: { id: string; testScore: number | null }
  nodes: { added: string[]; removed: string[]; changed: { id: string; from: any; to: any }[] }
  edges: { added: string[]; removed: string[] }
  prompts: { key: string; from: { version: number; text: string } | null; to: { version: number; text: string } | null }[]
  nodeConfig: { nodeId: string; from: Record<string, unknown>; to: Record<string, unknown> }[]
  code: { file: string; from: string | null; to: string | null }[]
  /** Who answers for the steps that name no model of their own; null in from or to is practice answers. */
  runWith: { from: string | null; to: string | null } | null
}
type Move = { kind: 'label'; label: 'staging' | 'live'; bundle: Bundle } | { kind: 'rollback'; from: Bundle; to: Bundle }

const FLOW: ['draft' | 'staging' | 'live', string, string][] = [
  ['draft', 'Draft', 'Where a new version starts. Safe to change.'],
  ['staging', 'Staging', 'Tried against stand-in or staging systems.'],
  ['live', 'Live', 'What real runs use right now.'],
]

export function Deployments({ name }: { name?: string }) {
  const { nameOf } = useWorkflowNames()
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const wfs = useGet<any[]>('/v1/workflows')
  const wf = Q.get('workflow') || name || wfs.data?.[0]?.name
  const d = useGet<Dep>(wf ? `/v1/workflows/${wf}/deployments` : null)
  const mx = useGet<{ cases: { id: string }[]; results: Record<string, Record<string, { score: number; status?: string | null }>> }>(wf ? `/v1/workflows/${wf}/test-matrix` : null)
  const me = useGet<any>('/v1/auth/me')
  const starters = useStarters(wf)
  const isOwner = !!me.data?.memberships?.some((m: any) => m.role === 'agency-owner')
  const { busy, act } = useAct(() => (d.reload(), mx.reload()))
  const [move, setMove] = useState<Move>()
  const [sure, setSure] = useState(false)
  const [compare, setCompare] = useState<{ from: string; to: string }>()
  const [runLabel, setRunLabel] = useState<'draft' | 'staging' | 'live'>()
  // what the last move to live did for the chat assistants of the workflow's blueprint
  const [assistants, setAssistants] = useState<{ workflow: string; text: string }>()
  const agency = !!me.data?.memberships?.some((m: any) => m.role === 'agency-owner' || m.role === 'agency-builder')
  const importer = agency ? <ImportWorkflow onDone={(w) => { wfs.reload(); Q.set({ workflow: w }); d.reload() }} /> : null

  const recent = useGet<{ items: { id: string; status: string; createdAt: string; error: string | null }[]; total: number; counts: Record<string, number> }>(wf ? `/v1/run-list?${new URLSearchParams({ workflow: wf, mode: 'live', limit: '60', from: new Date(Math.floor((Date.now() - 7 * 86400e3) / 3600e3) * 3600e3).toISOString() })}` : null)
  // the server gives every version, newest first, so a version is known by its place in that row and keeps its number
  const ver = (id: string) => verOf(d.data?.bundles ?? [], id)
  const byId = useMemo(() => Object.fromEntries((d.data?.bundles ?? []).map((b) => [b.id, b])) as Record<string, Bundle>, [d.data])
  const tallyOf = (id: string) => tally(mx.data?.cases ?? [], mx.data?.results[id])
  const rate = (id: string) => { const t = tallyOf(id); return t.scored ? { ok: t.ok, scored: t.scored } : null }
  const liveId = d.data?.labels.live?.bundleId
  const live = liveId ? byId[liveId] : undefined
  // the one live went back to if it is rolled back: the bundle that was on the label before this one was put there
  const target = d.data && liveId ? d.data.history.find((h) => h.label === 'live' && h.bundle_id === liveId && h.kind === 'set')?.previous_bundle_id : undefined
  const previous = target ? byId[target] : undefined

  // the bar is the best of live and the canary: a deployment going live may not pass fewer cases than either
  const canaryId = d.data?.labels.canary?.bundleId
  const gate = (b: Bundle) => {
    const bars = [['live', live?.id], ['canary', canaryId]].filter(([, id]) => id && id !== b.id).flatMap(([name, id]) => { const r = rate(id as string); return r ? [{ name: name as string, ...r }] : [] })
    const { total, purged } = tallyOf(b.id)
    return scoreGate(rate(b.id), total, bars, purged)
  }

  const allCols: Column<Bundle>[] = [
    { key: 'id', header: 'Version', primary: true, cell: (b) => <b title={`${b.id}${b.codeRef ? `, ${b.codeRef}` : ''}`}>{ver(b.id)}</b> },
    { key: 'created', header: 'Made', phone: 'bare', cell: (b) => <span className="muted" title={exact(b.createdAt)}>{ago(b.createdAt)}{b.createdBy ? ` by ${b.createdBy}` : ''}</span> },
    { key: 'code', header: 'Code', secondary: true, phone: 'hide', cell: (b) => <span className="op-mono muted">{b.codeRef ?? short(b.id)}</span> },
    { key: 'labels', header: 'Used as', phone: 'end', cell: (b) => <span className="row">{b.labels.length ? b.labels.map((l) => <Tag key={l}>{l}</Tag>) : null}</span> },
    { key: 'pass', header: 'Test cases passing', cell: (b) => { const r = rate(b.id); return r ? <span className="row"><Meter value={r.ok} max={r.scored} label={`${r.ok} of ${r.scored} cases pass`} tone={r.ok / r.scored >= 0.9 ? 'g' : 'w'} /><span className="op-num small">{r.ok} of {r.scored}</span></span> : <span className="muted small">Not scored. <a href={`#/tests?workflow=${wf}`}>Run the tests</a></span> } },
    { key: 'cmp', header: '', align: 'right', phone: 'wide', cell: (b) => (live && live.id !== b.id ? <button className="sm" onClick={() => setCompare({ from: live.id, to: b.id })}>Compare with live</button> : null) },
  ]

  const doMove = async () => {
    if (!move) return
    const ok = await act('move', async () => {
      if (move.kind === 'rollback') return POST(`/v1/workflows/${wf}/rollback`, { label: 'live' })
      return POST(`/v1/workflows/${wf}/labels`, { label: move.label, bundleId: move.bundle.id, })
    }, move.kind === 'rollback' ? `${ver(move.to.id)} is live again.` : `${ver(move.bundle.id)} is ${move.label === 'live' ? 'live' : 'on staging'}.`)
    if (ok) { setMove(undefined); setSure(false) }
    // an assistant of the blueprint can only be made once its workflow is live; a hosted server has no such route
    if (ok && !hosted && move.kind === 'label' && move.label === 'live') {
      const workflow = wf!
      setAssistants(undefined)
      await POST<{ made: string[]; waiting: WaitingAssistant[]; removed?: string[] }>(`/api/workflows/${encodeURIComponent(workflow)}/assistants`)
        .then((r) => { const text = liveWords(r); if (text) setAssistants({ workflow, text }) })
        .catch((e) => setAssistants({ workflow, text: `The assistants of the blueprint could not be made: ${(e as Error).message}` }))
    }
  }

  return (
    <>
      <PageHead title="Deployments" sub={!d.data ? 'Loading the versions' : live ? <>{ver(live.id)} of {nameOf(wf!)} is live since {ago(d.data.history.find((h) => h.label === 'live' && h.bundle_id === live.id)?.at ?? live.createdAt)}.{recent.data?.items.length ? ` ${recent.data.counts.failed ? num(recent.data.counts.failed) : 'None'} of its ${plural(recent.data.total, 'run')} this week failed.` : ''}</> : `No version of ${nameOf(wf!)} is live yet.`}>
        {wfs.data && wfs.data.length > 0 && <select aria-label="Workflow" value={wf} onChange={(e) => Q.set({ workflow: e.target.value })} style={{ width: 'auto' }}>{wfs.data.map((w) => <option key={w.name} value={w.name}>{nameOf(w.name)}</option>)}</select>}
        {importer}
      </PageHead>

      {wfs.error && !wfs.data ? <section className="card"><ErrorState what="workflows" error={wfs.error} retry={wfs.reload} /></section> : !wfs.data ? <section className="card"><Skeleton rows={5} /></section> : !wf ? <section className="card"><EmptyState title="No workflow yet" action={hosted ? undefined : <a href="#/ask"><button>Ask AI to build one</button></a>}>{hosted ? 'A workflow appears here once it has been deployed to this server.' : 'Build a workflow with Ask AI, then deploy it as a draft from its client folder.'}</EmptyState></section> : d.error && !d.data ? <section className="card"><ErrorState what="the deployments" error={d.error} retry={d.reload} /></section> : !d.data ? <section className="card"><Skeleton rows={6} label="Loading the deployments" /></section> : (
        <>
          {recent.data && recent.data.items.length > 4 && <RunStrip runs={recent.data.items} max={60} say={(r) => `${ago(r.createdAt)}. ${statusLabel(r.status)}${r.error ? `: ${r.error}` : ''}`} />}
          {assistants && assistants.workflow === wf && <p className="notice" role="status">{assistants.text}</p>}
          <section aria-label="Where each version is" className="col">
            <ol className="dp-flow">
              {FLOW.map(([label, title, hint], i) => {
                const l = d.data!.labels[label]
                const b = l ? byId[l.bundleId] : undefined
                const r = b ? rate(b.id) : null
                const same = label !== 'live' && b && liveId === b.id
                const next = label === 'draft' ? 'staging' : label === 'staging' ? 'live' : undefined
                const g = b && next === 'live' ? gate(b) : undefined
                return (
                  <li key={label} className="dp-step" data-label={label} data-empty={!b}>
                    <span className="dp-title">{title}{label === 'live' && l?.splitPercent && l.splitPercent < 100 ? <Tag tone="w">{l.splitPercent}%</Tag> : null}</span>
                    {b ? <>
                      <span className="dp-ver" title={b.id}>{ver(b.id)}</span>
                      <span className="small muted" title={exact(b.createdAt)}>Made {ago(b.createdAt)}{b.createdBy ? ` by ${b.createdBy}` : ''}</span>
                      {same && <span className="small muted">Same as live</span>}
                      {r ? <span className="row"><Meter value={r.ok} max={r.scored} label={`${title}: ${r.ok} of ${r.scored} test cases pass`} tone={r.ok / r.scored >= 0.9 ? 'g' : 'w'} /><span className="small op-num">{r.ok} of {r.scored} tests pass</span></span> : <span className="small muted">Not tested</span>}
                      <span className="row">
                        {!hosted && <button className="sm" onClick={() => setRunLabel(label)}>Run a sample</button>}
                        {label !== 'live' && live && live.id !== b.id && <button className="sm" onClick={() => setCompare({ from: live.id, to: b.id })}>What changed</button>}
                        {next && !same && <button className={`sm${next === 'live' ? ' pri' : ''}`} disabled={!!busy || (next === 'live' && !isOwner)} title={next === 'live' && !isOwner ? 'Only the agency owner makes a version live' : undefined} onClick={() => setMove({ kind: 'label', label: next, bundle: b })}>{next === 'staging' ? 'Move to staging' : 'Make live'}</button>}
                        {label === 'live' && previous && <button className="sm" disabled={!!busy || !isOwner} title={!isOwner ? 'Only the agency owner rolls back live' : undefined} onClick={() => setMove({ kind: 'rollback', from: b, to: previous })}>Roll back</button>}
                      </span>
                      {g && !same && <span className="small" style={{ color: g.tone === 'b' ? 'var(--bad)' : g.tone === 'w' ? 'var(--warn)' : 'var(--muted)' }}>{g.text}</span>}
                    </> : <><span className="small muted">{hint} Nothing is {label === 'live' ? 'live' : `on ${title.toLowerCase()}`} yet.</span>{label === 'draft' && !hosted && <span className="row"><button className="sm" onClick={() => setRunLabel('draft')}>Run a sample</button></span>}</>}
                  </li>
                )
              })}
              <li className="dp-step dp-prev" data-empty={!previous}>
                <span className="dp-title">Previous live</span>
                {previous ? <><span className="dp-ver" title={previous.id}>{ver(previous.id)}</span><span className="small muted">Roll back returns to this one.</span></> : <span className="small muted">Appears after something else goes live. It is what Roll back returns to.</span>}
              </li>
            </ol>
            <p className="op-note">A run that has started keeps its version. {!isOwner && me.data ? 'Only the agency owner can make a version live or roll it back.' : ''}</p>
          </section>

          <Section flush id="starters" title="What starts it" hint="Pause stops new runs. Runs already going carry on, and calls to the run API still work.">
            {starters.error && !starters.list ? <ErrorState what="what starts it" error={starters.error} retry={starters.reload} /> : !starters.list ? <Skeleton rows={2} label="Loading what starts it" />
              : starters.list.length === 0 ? <EmptyState title="Nothing starts this by itself">Add a mailbox or webhook on <a href="#/connections">Connections</a> or a <a href="#/schedules">schedule</a>.</EmptyState>
                : <StarterList list={starters.list} onToggle={async (x) => { if (await toggleStarter(x)) starters.reload() }} />}
          </Section>

          {d.data.labels.canary && <Canary wf={wf!} split={d.data.labels.canary.splitPercent ?? 100} rate={rate} onCompare={(from, to) => setCompare({ from, to })} />}

          {runLabel && <RunTest key={runLabel} workflow={wf!} label={runLabel} title={`Run a sample on ${runLabel}`} onRan={() => d.reload()} />}

          {compare && <ComparePanel wf={wf} from={compare.from} to={compare.to} bundles={d.data.bundles} onClose={() => setCompare(undefined)} onPick={setCompare} />}

          <Section flush id="all" title="All versions">
            {d.data.bundles.length === 0 ? <EmptyState title="No version yet">Deploy it as a draft from its client folder. It then shows here with a score once you run the tests.</EmptyState> : (
              <DataTable<Bundle> caption="Versions" rows={d.data.bundles} rowKey={(b) => b.id} columns={allCols} />
            )}
          </Section>

          <Section flush id="history" title="History">
            {d.data.history.length === 0 ? <EmptyState title="Nothing has moved yet" /> : (
              <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
                {d.data.history.map((h, i) => (
                  <li key={i}><div className="op-rowcard"><span className="top"><span>{h.bundle_id ? <b title={h.bundle_id}>{ver(h.bundle_id)}</b> : <b>Nothing</b>} {h.kind === 'rollback' ? 'is' : 'became'} {h.label}{h.kind === 'rollback' ? ' again, by a roll back' : ''}{h.previous_bundle_id && <span className="muted"> in place of {ver(h.previous_bundle_id)}</span>}</span><span className="small muted" title={exact(h.at)}>{h.by ?? 'system'}, {ago(h.at)}</span></span></div></li>
                ))}
              </ul>
            )}
          </Section>
        </>
      )}

      {move && (
        <Confirm title={move.kind === 'rollback' ? 'Roll live back?' : move.label === 'live' ? `Make ${ver(move.bundle.id)} live?` : `Move ${ver(move.bundle.id)} to staging?`} confirm={move.kind === 'rollback' ? 'Roll back' : move.label === 'live' ? 'Make live' : 'Move to staging'} danger={move.kind === 'rollback'} busy={busy === 'move'} disabled={move.kind === 'label' && move.label === 'live' && !gate(move.bundle).ok && !sure}
          onConfirm={doMove} onCancel={() => { setMove(undefined); setSure(false) }}>
          {move.kind === 'rollback' ? (
            <>
              <p>New runs of <b>{nameOf(wf!)}</b> go back to <b>{ver(move.to.id)}</b>. {ver(move.from.id)} stops being live but stays in the list, so you can make it live again.</p>
              <p className="small muted">Runs that already started finish on the version they started on. Nothing is deleted.</p>
            </>
          ) : move.label === 'live' ? (
            <>
              <p>New runs of <b>{nameOf(wf!)}</b> use <b>{ver(move.bundle.id)}</b> from now on.{live ? <> Roll back returns to {ver(live.id)}, which is live now.</> : ' Nothing was live before.'}</p>
              <p className="small muted">Runs that already started finish on the version they started on.</p>
              {starters.list && (starters.list.some((x) => x.on)
                ? <><p className="small"><b>Starting it from now on:</b></p><StarterList list={starters.list.filter((x) => x.on)} /></>
                : <p className="notice warn">Nothing starts this automatically yet. Add a mailbox or webhook on Connections, or a schedule.</p>)}
              <PracticeNotice workflow={wf!} bundle={move.bundle.id} env="live" />
              {(() => { const g = gate(move.bundle); return g.ok ? <p className="small muted">{g.text}</p> : (
                <div className="notice warn"><b>The tests say to wait.</b> {g.text}<label className="row" style={{ marginTop: 'var(--s2)' }}><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /> Make it live anyway</label></div>
              ) })()}
            </>
          ) : (
            <p>Staging will use <b>{ver(move.bundle.id)}</b>. Staging runs use stand-in or staging connections, so nothing real is touched. Live is not changed.</p>
          )}
        </Confirm>
      )}
    </>
  )
}

function ComparePanel({ wf, from, to, bundles, onClose, onPick }: { wf: string; from: string; to: string; bundles: Bundle[]; onClose: () => void; onPick: (c: { from: string; to: string }) => void }) {
  const c = useGet<Compare>(`/v1/workflows/${wf}/compare?from=${from}&to=${to}`)
  const a = bundles.find((b) => b.id === from)
  const b = bundles.find((x) => x.id === to)
  const ref = a && b && a.codeRef !== b.codeRef
  const code = ref || !!c.data?.code.length
  const n = c.data ? { prompts: c.data.prompts.length, models: c.data.nodeConfig.length, boxes: c.data.nodes.added.length + c.data.nodes.removed.length + c.data.nodes.changed.length, arrows: c.data.edges.added.length + c.data.edges.removed.length } : undefined
  return (
    <Section id="cmp" title={<>What changed from {verOf(bundles, from)} to {verOf(bundles, to)}</>}
      actions={<><select aria-label="Compare to" value={to} onChange={(e) => onPick({ from, to: e.target.value })} style={{ width: 'auto', minHeight: 32 }}>{bundles.filter((x) => x.id !== from).map((x) => <option key={x.id} value={x.id}>{verOf(bundles, x.id)}{x.labels.length ? ` (${x.labels.join(', ')})` : ''}</option>)}</select><button className="sm" onClick={onClose}>Close</button></>}>
      <Async state={c} what="the comparison" rows={4}>{() => (
        <div className="col">
          <div className="row">
            <Tag tone={n!.prompts ? 'a' : 'n'}>{plural(n!.prompts, 'prompt')} changed</Tag><Tag tone={n!.models ? 'a' : 'n'}>{plural(n!.models, 'step setting', 'step settings')} changed</Tag><Tag tone={n!.boxes ? 'a' : 'n'}>{plural(n!.boxes, 'step')} changed</Tag><Tag tone={n!.arrows ? 'a' : 'n'}>{plural(n!.arrows, 'arrow')} changed</Tag><Tag tone={code ? 'a' : 'n'}>{code ? 'Code changed' : 'Same code'}</Tag>
          </div>
          {c.data!.prompts.map((p) => (
            <div key={p.key} className="col" style={{ gap: 'var(--s1)' }}><b>Prompt {p.key}</b><span className="small muted">Version {p.from?.version ?? 'none'} to version {p.to?.version ?? 'none'}</span><TextDiff a={p.from?.text ?? ''} b={p.to?.text ?? ''} /></div>
          ))}
          {c.data!.nodeConfig.length > 0 && <div className="col" style={{ gap: 'var(--s1)' }}><b>Settings and models</b><ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{c.data!.nodeConfig.map((x) => <li key={x.nodeId}>Step <b>{x.nodeId}</b>: {Object.keys({ ...x.from, ...x.to }).filter((k) => JSON.stringify(x.from[k]) !== JSON.stringify(x.to[k])).map((k) => `${k} ${x.from[k] === undefined ? 'was not set' : `was ${JSON.stringify(x.from[k])}`}, now ${x.to[k] === undefined ? 'unset' : JSON.stringify(x.to[k])}`).join('; ')}</li>)}</ul></div>}
          {c.data!.runWith && <p className="small" style={{ margin: 0 }}><b>Runs with</b> {c.data!.runWith.to ? answerName(c.data!.runWith.to) : 'practice answers'}, was {c.data!.runWith.from ? answerName(c.data!.runWith.from) : 'practice answers'}</p>}
          {(c.data!.nodes.added.length > 0 || c.data!.nodes.removed.length > 0 || c.data!.nodes.changed.length > 0) && <div className="col" style={{ gap: 'var(--s1)' }}><b>Steps</b><ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{c.data!.nodes.added.map((x) => <li key={x}>Added <b>{x}</b></li>)}{c.data!.nodes.removed.map((x) => <li key={x}>Removed <b>{x}</b></li>)}{c.data!.nodes.changed.map((x) => <li key={x.id}>Changed <b>{x.id}</b></li>)}</ul></div>}
          {(c.data!.edges.added.length > 0 || c.data!.edges.removed.length > 0) && <div className="col" style={{ gap: 'var(--s1)' }}><b>Arrows</b><ul className="small op-mono" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{c.data!.edges.added.map((x) => <li key={x}>+ {x}</li>)}{c.data!.edges.removed.map((x) => <li key={x}>- {x}</li>)}</ul></div>}
          {c.data!.code.map((f) => (
            <div key={f.file} className="col" style={{ gap: 'var(--s1)' }}><b>{f.from === null ? 'Added' : f.to === null ? 'Removed' : 'Changed'} <span className="op-mono">{f.file}</span></b><TextDiff a={f.from ?? ''} b={f.to ?? ''} /></div>
          ))}
          {ref && <p className="small">Code reference: <span className="op-mono">{a?.codeRef ?? 'none'}</span> to <span className="op-mono">{b?.codeRef ?? 'none'}</span></p>}
          {n && !n.prompts && !n.models && !n.boxes && !n.arrows && !code && !c.data!.runWith && <p className="muted small">These two versions are the same in every way that affects a run.</p>}
        </div>
      )}</Async>
    </Section>
  )
}

interface LiveRow { bundleId: string; runs: number; finished: number; failed: number; waiting: number; finishedRate: number | null; personRate: number | null; correctionRate: number | null; retriesPerRun: number | null; avgCostUsd: number | null; avgMs: number | null }

/** The canary: a share of new live runs on another deployment, its live numbers beside live's, and both test scores. */
function Canary({ wf, split, rate, onCompare }: { wf: string; split: number; rate: (id: string) => { ok: number; scored: number } | null; onCompare: (from: string, to: string) => void }) {
  const c = useGet<{ labels: Record<string, { bundleId: string; splitPercent: number }>; since: string | null; bundles: LiveRow[] }>(`/v1/monitoring/${encodeURIComponent(wf)}/compare`)
  return (
    <Section id="canary" title={<>Canary: {split}% of new live runs</>} hint="New live runs are split by run id: this share goes to the canary version, the rest to live.">
      <Async state={c} what="the canary numbers" rows={3}>{() => {
        const liveId = c.data!.labels.live?.bundleId
        const canaryId = c.data!.labels.canary?.bundleId
        const cols = c.data!.bundles.map((b) => ({ ...b, name: b.bundleId === canaryId ? 'Canary' : b.bundleId === liveId ? 'Live' : short(b.bundleId) }))
        const t = (id: string) => { const r = rate(id); return r ? `${r.ok} of ${r.scored}` : 'not scored' }
        const rows: [string, (b: LiveRow) => string][] = [
          ['Live runs', (b) => String(b.runs)],
          ['Finished', (b) => pct(b.finishedRate)],
          ['Needed a person', (b) => pct(b.personRate)],
          ['Corrected by a person', (b) => pct(b.correctionRate)],
          ['Step retries per run', (b) => (b.retriesPerRun === null ? '-' : b.retriesPerRun.toFixed(2))],
          ['Cost per run', (b) => usd(b.avgCostUsd)],
          ['Time per run', (b) => dur(b.avgMs)],
          ['Test cases passing', (b) => t(b.bundleId)],
        ]
        return (
          <div className="col">
            <ScrollTable label="Live and canary side by side">
              <table className="op-table">
                <thead><tr><th></th>{cols.map((b) => <th key={b.bundleId} className="r">{b.name} <span className="op-mono small muted">{short(b.bundleId)}</span></th>)}</tr></thead>
                <tbody>{rows.map(([label, f]) => <tr key={label}><td>{label}</td>{cols.map((b) => <td key={b.bundleId} className="r op-num">{f(b)}</td>)}</tr>)}</tbody>
              </table>
            </ScrollTable>
            {liveId && canaryId && <span className="row"><button className="sm" onClick={() => onCompare(liveId, canaryId)}>What changed between live and the canary</button><a className="small" href={`#/tests?workflow=${encodeURIComponent(wf)}`}>Test results per case</a></span>}
          </div>
        )
      }}</Async>
    </Section>
  )
}
