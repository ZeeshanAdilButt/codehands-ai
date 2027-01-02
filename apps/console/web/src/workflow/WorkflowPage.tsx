import { tookFromFiles } from '../draft-behind'
import { Suspense, lazy, useContext, useEffect, useMemo, useState } from 'react'
import { ApiError, Hosted, POST, getTenant, useGet } from '../api'
import type { WaitingAssistant } from '../assistants'
import { ConfirmRefusal, SetupReport, refusedFor, type Refused } from '../SetupReport'
import type { DocumentsChat } from '../setup-report'
import { cannotChange, type RebuildCheck } from '../ask-start'
import { boxStats } from '../canvas-stats'
import { Canvas, type Graph } from '../Canvas'
import { UndoStack } from '../history'
import { useQuery } from '../operate-ui'
import { PromptConflicts, type PromptChoices, type PromptConflict } from '../PromptConflicts'
import { AddBoxDialog, ArrowDrawer, StepSettings, useEditor } from '../screens/CanvasEditor'
import { BuildSteps } from '../screens/Client'
import { WorkflowFilesButton, type ProjectsInfo } from '../screens/Projects'
import { Bench } from '../screens/Playground'
import { BoxDrawer } from '../screens/Workflows'
import { Button, Chip, EmptyState, ErrorBox, LinkButton, Loading, Notice, PageHeader, SegmentedControl, Skeleton, Tabs, confirmDialog, toast } from '../ui'
import { PromptsTab, RunsTab, SettingsTab, StoredCode, TestsTab, VersionsTab } from './tabs'
import './workflow.css'

// the viewer is a file of its own, read when the Code tab is opened
const CodePane = lazy(() => import('./CodePane'))

export type WorkflowTab = 'try' | 'canvas' | 'code' | 'prompts' | 'tests' | 'runs' | 'versions' | 'settings'
const LABELS: Record<WorkflowTab, string> = { try: 'Try and change', canvas: 'Steps', code: 'Code', prompts: 'Prompts', tests: 'Tests', runs: 'Runs', versions: 'Versions', settings: 'Settings' }
/** Which picture the canvas shows: the files on this computer, or what is deployed under a label. */
const COPY = 'files'

const NO_CODE = 'Some steps have no code yet'
const PROBLEMS = 'The workflow has problems to fix first'

/**
 * The page of one workflow, whether it is known by its folder on this computer, by what is deployed, or both. The tab, the
 * step and the file are in the address, so every one of them can be linked to.
 */
export function WorkflowPage({ folder, workflow, owner }: { folder?: string; workflow?: string; owner: boolean }) {
  const hosted = useContext(Hosted)
  const Q = useQuery()
  const c = useGet<any>(folder ? `/api/clients/${folder}` : null, { every: 4000 })
  const d = c.data
  const name: string | undefined = workflow ?? d?.workflow ?? undefined
  const wf = useGet<any>(name ? `/v1/workflows/${encodeURIComponent(name)}` : null)
  const proj = useGet<ProjectsInfo>(folder ? '/api/projects' : null).data
  const labels = Object.keys(wf.data?.labels ?? {}).sort((a, b) => (a === 'live' ? -1 : b === 'live' ? 1 : a < b ? -1 : 1))

  // only a workflow that Ask AI wrote has a plan it can go on from; one made by hand is changed on its steps
  const plan = useGet<RebuildCheck>(folder && !hosted ? `/api/clients/${encodeURIComponent(folder)}/rebuild-check` : null)
  const canAsk = !!plan.data && !cannotChange(plan.data, false)
  const tabs = (Object.keys(LABELS) as WorkflowTab[]).filter((t) => !hosted || !['try', 'tests', 'settings'].includes(t))
  // a workflow opens where it is tried and changed; one that cannot run yet opens on its steps
  const start: WorkflowTab = hosted || (d?.check && (!d.check.ok || d.check.needsCode.length > 0)) ? 'canvas' : 'try'
  const asked = Q.get('tab') || (Q.get('test') ? 'tests' : start)
  const tab = tabs.includes(asked as WorkflowTab) ? (asked as WorkflowTab) : start
  const goTo = (t: WorkflowTab, more: Record<string, string | undefined> = {}) => Q.set({ tab: t, run: undefined, sample: undefined, step: undefined, file: undefined, test: undefined, version: undefined, with: undefined, ...more }, false)

  const stored = <StoredCode workflow={name} deployed={!!wf.data} version={Q.get('version')} against={Q.get('with')} onPick={(v) => Q.set({ version: v.version, with: v.with })} onStep={(id) => goTo('canvas', { step: id })} />

  const [busy, setBusy] = useState(false)
  const [deploys, setDeploys] = useState(0)
  // what the last deploy still needs, shown until the page is left
  const [needsStaging, setNeedsStaging] = useState<string[]>()
  // what the last deploy set up besides the workflow, and a refusal that a button can mend
  const [setup, setSetup] = useState<{ setup?: DocumentsChat; waiting?: WaitingAssistant[] }>()
  const [refused, setRefused] = useState<Refused>()
  // prompts that changed on screen and in the file, and what was already answered for earlier ones
  const [conflicts, setConflicts] = useState<PromptConflict[]>([])
  const [answers, setAnswers] = useState<PromptChoices>({})

  const title = folder ?? workflow ?? ''
  const head = (actions?: React.ReactNode, sub?: React.ReactNode) => <PageHeader title={title} breadcrumbs={[{ label: 'Workflows', href: '#/workflows' }, { label: title }]} description={sub} actions={actions} />
  if (folder && c.error && !d) return <>{head()}<ErrorBox error={c.error} onRetry={c.reload} /></>
  if (folder && !d) return <>{head()}<Skeleton h={420} /></>
  // neither a folder here nor anything deployed: an old link or a typing mistake, not a workflow to run
  if (!folder && wf.status === 404) return <>{head()}<EmptyState icon="search" title={`There is no workflow called ${title}`} action={<LinkButton variant="primary" href="#/workflows">All workflows</LinkButton>}>It may have been removed, or the address is mistyped.</EmptyState></>

  const check = d?.check
  const missing: number = check?.needsCode.length ?? 0
  const blocked = !check ? undefined : missing ? NO_CODE : !check.ok ? PROBLEMS : undefined

  const deploy = async (promptChoices: PromptChoices = {}) => {
    setBusy(true)
    try {
      const r = await POST(`/api/clients/${folder}/deploy`, { promptChoices })
      setConflicts([])
      setAnswers({})
      toast(`Deployed as draft. ${tookFromFiles(r)}`.trim())
      setRefused(undefined)
      setSetup({ setup: r.documentsAndChat, waiting: r.assistantsWaiting })
      c.reload()
      wf.reload()
      setDeploys((n) => n + 1)
      setNeedsStaging(r.needsStaging)
    } catch (e) {
      const found: PromptConflict[] | undefined = e instanceof ApiError ? e.body?.promptConflicts : undefined
      if (found) {
        setAnswers(promptChoices)
        setConflicts(found)
      } else if (refusedFor(e)) setRefused(refusedFor(e))
      else toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }

  const problems: { text: string; hint?: string }[] = check ? check.errors : []
  return (
    <>
      {head(
        <>
          {labels.map((l) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l === 'live' ? 'Live' : l === 'draft' ? 'Draft' : l}</Chip>)}
          {folder && canAsk && <LinkButton icon="sparkles" href={`#/ask?into=${encodeURIComponent(folder)}`}>Change it with Ask AI</LinkButton>}
          {folder && tab !== 'try' && <Button icon="rocket" loading={busy} disabled={busy || !!blocked} title={blocked} onClick={() => void deploy()}>Deploy as draft</Button>}
          {!hosted && name && !blocked && tab !== 'try' && <Button variant="primary" icon="play" onClick={() => goTo('try')}>Try it</Button>}
        </>,
        d?.description ? <span className="wf-desc" title={d.description}>{d.description}</span> : undefined,
      )}
      <Tabs label="Parts of the workflow" tabs={tabs.map((t) => [t, LABELS[t]] as [WorkflowTab, string])} value={tab} onChange={(t) => goTo(t)} />

      {missing > 0 && tab !== 'code' && <Notice tone="warn" action={<Button size="sm" onClick={() => goTo('code')}>Write the code</Button>}>{missing === 1 ? <><b>{check.needsCode[0].label ?? check.needsCode[0].nodeId}</b> has no code yet.</> : `${missing} steps have no code yet.`} Then you can deploy.</Notice>}
      {!missing && problems.length > 0 && (
        <Notice tone="bad"><b>{problems.length === 1 ? 'One problem to fix before you can deploy' : `${problems.length} problems to fix before you can deploy`}</b>
          <ul className="wf-problems">{problems.map((e, i) => <li key={i}>{e.text}{e.hint && <span className="muted"> {e.hint}</span>}</li>)}</ul></Notice>
      )}
      {needsStaging && (
        <Notice tone={needsStaging.length ? 'warn' : 'good'} action={tab === 'tests' ? undefined : <Button size="sm" onClick={() => goTo('tests')}>Run a test</Button>}>
          <b>Deployed as draft.</b>{needsStaging.length > 0 && <> Drafts use test connections. Set these up on <a href="#/connections">Connections</a>: {needsStaging.join(', ')}.</>}
        </Notice>
      )}

      {refused && <ConfirmRefusal refused={refused} onDone={() => { setRefused(undefined); toast('Confirmed. Deploy as draft again.') }} />}
      {setup && <SetupReport setup={setup.setup} waiting={setup.waiting} folder={folder ?? undefined} />}

      {tab === 'try' && (blocked ? <EmptyState icon="flask" title="It can be tried once the problems above are fixed" /> : name ? <Bench key={name} workflow={name} owner={owner} onSteps={() => goTo('canvas')} onVersions={() => wf.reload()} /> : <Skeleton h={320} />)}
      {tab === 'canvas' && <CanvasTab key={folder ?? name} folder={folder} d={d} name={name} labels={labels} known={wf.status === 404 || !!wf.data} reload={c.reload} onCode={hosted ? undefined : (id) => goTo('code', { step: id })} step={Q.get('step')} />}
      {tab === 'code' && (folder ? (
        <Suspense fallback={<Loading what="the files" />}>
          <CodePane folder={folder} step={Q.get('step')} file={Q.get('file')} onFile={(f) => Q.set({ file: f, step: undefined })} onStep={(id) => goTo('canvas', { step: id })} onChange={c.reload}
            aside={<BuildSteps d={d} proj={proj} onChange={c.reload} />}
            actions={proj?.enabled && proj.current ? <WorkflowFilesButton key={`${proj.current.key}/${getTenant()}/${folder}`} projectKey={proj.current.key} tenant={getTenant()} name={folder} disabled={busy} /> : undefined} />
        </Suspense>
      ) : hosted ? (wf.data || wf.error ? stored : <Loading what="the files" />) : name ? <NoFolder workflow={name} /> : null)}
      {tab === 'prompts' && <PromptsTab folder={folder} ir={d?.ir} workflow={name} labels={labels} pick={Q.get('prompt')} onPick={(prompt) => Q.set({ prompt })} />}
      {tab === 'tests' && <TestsTab folder={folder} d={d} workflow={name} ready={!folder || !blocked} deployed={!!wf.data} refresh={deploys} onRan={wf.data ? undefined : wf.reload} onSaved={c.reload} deploy={folder && !blocked ? { run: () => void deploy(), busy } : undefined} />}
      {tab === 'runs' && <RunsTab workflow={name} deployed={!!wf.data} />}
      {tab === 'versions' && (Q.get('version') ? <>
        <div className="row"><Button size="sm" icon="chevronLeft" onClick={() => goTo('versions')}>All versions</Button></div>
        {wf.data ? stored : <Loading what="the files" />}
      </> : <VersionsTab workflow={name} deployed={!!wf.data} refresh={deploys} onOpen={(v) => goTo('versions', v)} />)}
      {tab === 'settings' && <SettingsTab workflow={name} folder={folder} d={d} owner={owner} blocked={blocked} />}
      {conflicts.length > 0 && <PromptConflicts conflicts={conflicts} busy={busy} onClose={() => { setConflicts([]); setAnswers({}) }} onChoose={(picked) => void deploy({ ...answers, ...picked })} />}
    </>
  )
}

/** A workflow from a blueprint, or made on the screen: its files are written to this computer when the owner asks for them. */
function NoFolder({ workflow }: { workflow: string }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const get = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const r = await POST<{ folder: string }>(`/api/workflows/${encodeURIComponent(workflow)}/folder`, {})
      location.hash = `#/clients/${r.folder}?tab=code`
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <>
      <EmptyState icon="folder" title="The code is not on this computer yet" action={<Button variant="primary" loading={busy} disabled={busy} onClick={() => void get()}>Get the code</Button>}>
        This makes a folder with the workflow, its prompts, its tests and the code of its own steps. What is live does not change until you deploy.
      </EmptyState>
      {error && <Notice tone="bad">{error}</Notice>}
    </>
  )
}

/** The picture of the workflow. The working copy can be changed; what is deployed is only looked at. */
function CanvasTab({ folder, d, name, labels, known, reload, onCode, step }: { folder?: string; d: any; name?: string; labels: string[]; known: boolean; reload: () => void; onCode?: (id: string) => void; step: string }) {
  const hosted = useContext(Hosted)
  const [picked, setPicked] = useState<string>()
  const shows = [...(folder ? [COPY] : []), ...labels]
  const show = picked && shows.includes(picked) ? picked : shows[0]
  const label = show && show !== COPY ? show : undefined
  const g = useGet<{ graph: Graph; ir: any; check: any }>(label && name ? `/v1/workflows/${encodeURIComponent(name)}/graph?label=${label}` : null)
  const mon = useGet<{ byBox: any[] }>(name && labels.length ? `/v1/monitoring/${encodeURIComponent(name)}` : null)
  const [sel, setSel] = useState<string | null>(step || null)
  useEffect(() => { if (step) setSel(step) }, [step])
  const [edge, setEdge] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const history = useMemo(() => new UndoStack(), [folder])
  const ed = useEditor(folder ?? '', () => { setEdge(null); reload() }, history)
  const view: { graph: Graph; ir: any } | undefined = show === COPY ? (d.graph ? { graph: d.graph, ir: d.ir } : undefined) : g.data
  const stats = useMemo(() => boxStats(view?.ir, mon.data?.byBox), [view?.ir, mon.data?.byBox])

  if (!shows.length) return known ? <EmptyState icon="workflow" title="Not deployed yet">{hosted ? 'This workflow appears here once it has been deployed to this server.' : 'The picture appears after the first deploy. Running a test deploys a draft.'}</EmptyState> : <Skeleton h={420} />
  if (show === COPY && !view) return <EmptyState icon="workflow" title="workflow.yaml cannot be read">{d.check.errors[0]?.text}</EmptyState>

  const deleteSteps = async (ids: string[]) => {
    const names = ids.map((i) => `"${view!.ir.nodes[i]?.label ?? i}"`).join(', ')
    const ok = await confirmDialog({
      title: ids.length === 1 ? `Delete the step ${names}?` : `Delete ${ids.length} steps?`,
      body: <p>{ids.length === 1 ? 'Its arrows go with it' : `${names} go, with their arrows`}. This cannot be undone here.</p>,
      confirmLabel: 'Delete', tone: 'danger',
    })
    if (!ok) return
    for (const id of ids) await ed.run({ op: 'delete-box', id }, { record: false })
    history.clear()
    setSel(null)
  }
  const deleteEdge = async (id: string) => {
    const e = view!.graph.edges.find((x) => x.id === id)
    if (!e) return
    await ed.run({ op: 'disconnect', from: e.from, port: e.port, to: e.to })
    setEdge(null)
  }
  const editing = show === COPY
  const arrow = editing && edge ? view?.graph.edges.find((e) => e.id === edge) : undefined
  const drawer = view && sel && view.ir.nodes[sel] ? (
    <BoxDrawer key={`${show}:${sel}`} id={sel} ir={view.ir} onClose={() => setSel(null)} onCode={onCode ? () => onCode(sel) : undefined}
      {...(editing ? { extraLabel: 'Settings', extraFirst: true, extra: <StepSettings id={sel} graph={view.graph} ir={view.ir} ed={ed} onDelete={() => void deleteSteps([sel])} /> } : {})} />
  ) : arrow ? <ArrowDrawer edge={arrow} graph={view!.graph} ed={ed} onClose={() => setEdge(null)} onDelete={() => void deleteEdge(arrow.id)} /> : null

  return (
    <div className="wf-canvas">
      {shows.length > 1 && <SegmentedControl label="Show" value={show!} onChange={(v) => { setPicked(v); setSel(null); setEdge(null) }} options={shows.map((s) => ({ id: s, label: s === COPY ? 'Your files' : s === 'live' ? 'Live' : s === 'draft' ? 'Draft' : s }))} />}
      <ErrorBox error={label ? g.error : undefined} onRetry={g.reload} />
      {label && !g.data ? !g.error && <Skeleton h={420} /> : view && (
        <Canvas graph={view.graph} stats={stats} selected={sel} onSelect={(id) => { setEdge(null); setSel(id) }} drawer={drawer} history={editing ? history : undefined}
          layoutKey={editing ? `client:${getTenant()}:${folder}` : `wf:${getTenant()}:${name}:${label}`}
          editing={editing ? { onConnect: (from, port, to) => void ed.run({ op: 'connect', from, port, to }), selectedEdge: edge, onSelectEdge: (id) => { if (id) setSel(null); setEdge(id) }, onAddBox: () => setAdding(true), onDeleteBoxes: (ids) => void deleteSteps(ids), onDeleteEdge: (id) => void deleteEdge(id) } : undefined} />
      )}
      {adding && <AddBoxDialog ed={ed} onClose={() => setAdding(false)} />}
    </div>
  )
}
