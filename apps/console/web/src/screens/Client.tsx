import { useEffect, useMemo, useState } from 'react'
import { ApiError, POST, getTenant, go, useGet } from '../api'
import { AskWith } from '../AskWith'
import { PhaseModels, usePhaseModels } from '../PhaseModels'
import { Canvas } from '../Canvas'
import { UndoStack } from '../history'
import { usageText } from '../usage'
import { testSummary } from '../tests-text'
import { Button, Card, Chip, Dialog, Diff, EmptyState, ErrorBox, IconButton, Input, LinkButton, Loading, Notice, PageHeader, Select, Skeleton, Spinner, Field, Textarea, confirmDialog, toast, useDialog } from '../ui'
import { BoxDrawer } from './Workflows'
import { DataTables } from '../DataTables'
import { RunTest } from '../RunTest'
import { TeamHandoff } from './TeamHandoff'
import { CommitDialog, WorkflowFilesButton, type ProjectsInfo } from './Projects'
import { AddBoxDialog, CanvasEditor, useEditor } from './CanvasEditor'
import { PromptConflicts, type PromptChoices, type PromptConflict } from '../PromptConflicts'
import { DownloadForServer } from '../ServerMove'

const tenantOf = () => getTenant()
const chk = (s: string): 'success' | 'danger' | undefined => (s === 'pass' ? 'success' : s === 'fail' ? 'danger' : undefined)

export function Client({ name, owner }: { name: string; owner: boolean }) {
  const c = useGet<any>(`/api/clients/${name}`, { every: 4000 })
  const choices = usePhaseModels()
  const [fallback, setProvider] = useState<string | null>(null)
  const implementation = choices.pick('implement', fallback)
  const provider = implementation.provider
  const [review, setReview] = useState<{ id: string; text: string; provider: string; model?: string }>()
  const [sel, setSel] = useState<string | null>(null)
  const [file, setFile] = useState<string | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [buildId, setBuildId] = useState<string | null>(null)
  const [edge, setEdge] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const history = useMemo(() => new UndoStack(), [name])
  const ed = useEditor(name, () => { setEdge(null); c.reload() }, history)
  const build = useGet<any>(buildId ? `/api/builds/${buildId}` : null, { every: buildId ? 1500 : undefined })
  const proj = useGet<ProjectsInfo>('/api/projects')
  const [committing, setCommitting] = useState(false)
  const [deploys, setDeploys] = useState(0)
  // what the last Deploy as draft still needs, shown until the page is left
  const [needsStaging, setNeedsStaging] = useState<string[]>()
  const [addingCase, setAddingCase] = useState(false)
  const [reason, setReason] = useState('')
  const [repairs, setRepairs] = useState(2)
  // prompts that changed on screen and in the file, and what was already answered for earlier ones
  const [conflicts, setConflicts] = useState<PromptConflict[]>([])
  const [answers, setAnswers] = useState<PromptChoices>({})

  useEffect(() => setReason(''), [buildId])
  useEffect(() => {
    // keep the last build on screen after a reload
    const latest = c.data?.builds?.[0]
    if (!buildId && latest && ['running', 'review'].includes(latest.status)) setBuildId(latest.id)
  }, [c.data?.builds?.[0]?.id])

  if (c.error && !c.data) return <><PageHeader title={name} breadcrumbs={[{ label: 'Workflows', href: '#/workflows' }, { label: name }]} /><ErrorBox error={c.error} onRetry={c.reload} /></>
  if (!c.data) return <><PageHeader title={name} breadcrumbs={[{ label: 'Workflows', href: '#/workflows' }, { label: name }]} /><Skeleton h={420} /></>
  const d = c.data
  const check = d.check
  const rec = build.data
  const failed: any[] = rec?.checks.filter((k: any) => k.status === 'fail') ?? []
  // test cases that did not run are listed with their reasons under the counts
  const untested: any[] = rec?.checks.filter((k: any) => k.status === 'not run' && !k.testCase) ?? []
  const tests = testSummary(rec ?? {})
  const names = (list: any[]) => list.map((k) => k.name).join(', ')
  // builds made before repairs existed have no attempts
  const attempts: any[] = rec?.attempts ?? []
  const checked = attempts.filter((a) => a.finishedAt).at(-1)

  const startBuild = async (boxes: string[] | 'all') => {
    setBusy('build')
    try {
      const r = await POST(`/api/clients/${name}/builds`, { ...implementation, boxes, repairs })
      setBuildId(r.id)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(null)
    }
  }
  const reviewer = choices.pick('review', fallback ?? rec?.provider ?? provider)
  const askReview = async () => {
    if (!await confirmDialog({ title: 'Send the proposed diff for review?', body: `The allowed changes and check results will go to ${reviewer.provider} (${reviewer.model || 'configured model'}). Check for private data first. This call can cost money. You still decide whether to accept.`, confirmLabel: 'Request AI review' })) return
    setBusy('review')
    try {
      const result = await POST(`/api/builds/${rec.id}/review`, reviewer)
      setReview({ ...result, id: rec.id })
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(null)
    }
  }
  const decide = async (a: 'accept' | 'reject') => {
    if (a === 'reject' && !(await confirmDialog({ title: 'Reject this build?', body: 'The sandboxed working copy is deleted. Nothing in the client folder changes.', confirmLabel: 'Reject the build', tone: 'danger' }))) return
    setBusy(a)
    try {
      const r = await POST(`/api/builds/${buildId}/${a}`, a === 'accept' && failed.length ? { reason } : {})
      const broken = a === 'accept' ? r.loaded.failed : []
      if (broken.length) toast(`Accepted, but this code does not load: ${broken.map((f: any) => `${f.file}: ${f.error}`).join('; ')}`, true)
      else toast(a === 'accept' ? 'Accepted. The files are in the client folder. Nothing was committed or pushed.' : 'Rejected. The working copy was removed.')
      build.reload()
      c.reload()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(null)
    }
  }
  const deploy = async (promptChoices: PromptChoices = {}) => {
    setBusy('deploy')
    try {
      const r = await POST(`/api/clients/${name}/deploy`, { promptChoices })
      setConflicts([])
      setAnswers({})
      toast(`Deployed as draft${r.promptsSeeded.length ? `, ${r.promptsSeeded.length} prompt(s) added from files` : ''}${r.promptsKept.length ? `. Kept the screen text of ${r.promptsKept.join(', ')}` : ''}.`)
      c.reload()
      setDeploys((n) => n + 1)
      setNeedsStaging(r.needsStaging)
    } catch (e) {
      const found: PromptConflict[] | undefined = e instanceof ApiError ? e.body?.promptConflicts : undefined
      if (found) {
        setAnswers(promptChoices)
        setConflicts(found)
      } else toast((e as Error).message, true)
    } finally {
      setBusy(null)
    }
  }
  const deleteBoxes = async (ids: string[]) => {
    const labels = ids.map((i) => `"${d.ir.nodes[i]?.label ?? i}"`)
    const ok = await confirmDialog({
      title: ids.length === 1 ? `Delete the box ${labels[0]}?` : `Delete ${ids.length} boxes?`,
      body: <><p>{labels.join(', ')} will be removed from <code>workflow.yaml</code>, and so will every arrow that touches {ids.length === 1 ? 'it' : 'them'}. Boxes that read {ids.length === 1 ? 'its' : 'their'} output will show a problem to fix.</p><p className="muted small">This cannot be undone from here. If the folder is in git, you can restore the file from there.</p></>,
      confirmLabel: ids.length === 1 ? 'Delete the box' : `Delete ${ids.length} boxes`, tone: 'danger',
    })
    if (!ok) return
    for (const id of ids) await ed.run({ op: 'delete-box', id }, { record: false })
    history.clear()
    setSel(null)
  }
  const deleteEdge = async (id: string) => {
    const e = d.graph.edges.find((x: any) => x.id === id)
    if (!e) return
    await ed.run({ op: 'disconnect', from: e.from, port: e.port, to: e.to })
    setEdge(null)
  }

  const drawer = sel && d.ir?.nodes[sel] ? (
    <BoxDrawer id={sel} ir={d.ir} onClose={() => setSel(null)} extraLabel="Manage" extra={<div className="col"><p className="muted small">Removing a box rewrites <code>workflow.yaml</code>. Arrows that touch it are removed.</p><div className="row"><Button variant="danger" icon="trash" disabled={ed.busy} onClick={() => void deleteBoxes([sel])}>Delete this box</Button></div></div>} />
  ) : null
  return (
    <>
      <PageHeader title={d.name} breadcrumbs={[{ label: 'Workflows', href: '#/workflows' }, { label: d.name }]} description={d.description || 'A client folder written by Ask AI.'}
        actions={<>
          {proj.data?.enabled && proj.data.current && <WorkflowFilesButton key={`${proj.data.current.key}/${tenantOf()}/${d.name}`} projectKey={proj.data.current.key} tenant={tenantOf()} name={d.name} disabled={!!busy || rec?.status === 'running'} />}
          {d.workflow && <LinkButton href={`#/workflow/${d.workflow}`} icon="workflow">Open workflow</LinkButton>}
          {d.workflow && <DownloadForServer name={d.name} disabled={d.files.includes('tables.yaml') ? 'Its own data tables cannot be created on a server yet' : check.needsCode.length ? 'Build the boxes that need code first' : !check.ok ? 'Fix the compiler problems first' : undefined} />}
          <Button variant="primary" icon="rocket" loading={busy === 'deploy'} disabled={!!busy || !check.ok || check.needsCode.length > 0} onClick={() => void deploy()} title={check.needsCode.length ? 'Build the boxes that need code first' : !check.ok ? 'Fix the compiler problems first' : undefined}>{busy === 'deploy' ? 'Deploying' : 'Deploy as draft'}</Button>
        </>} />

      {check.needsCode.length > 0 ? (
        <Notice tone="warn" action={<Button size="sm" iconRight="arrowRight" onClick={() => document.getElementById('build-it')?.scrollIntoView({ block: 'start' })}>Go to Build it</Button>}>Build the boxes that need code first. Then Deploy as draft works.</Notice>
      ) : !check.ok && <Notice tone="warn">Fix the compiler problems below first. Then Deploy as draft works.</Notice>}

      {needsStaging && (
        <Notice tone={needsStaging.length ? 'warn' : 'good'}>
          <b>Deployed as draft.</b>{needsStaging.length > 0 && <> Drafts use staging connections. Set these up on <a href="#/connections">Connections</a> with "Used for: drafts and tests": {needsStaging.join(', ')}.</>}{' '}
          Next, <button type="button" className="linklike" onClick={() => document.getElementById('run-test')?.scrollIntoView({ block: 'start' })}>run a test</button> on this page, then make it live on <a href="#/deployments">Deployments</a>.
        </Notice>
      )}

      {d.files.includes('spec.json') && <TeamHandoff key={`${proj.data?.current?.key}/${tenantOf()}/${d.name}`} tenant={tenantOf()} name={d.name} project={proj.data?.current} />}
      <PhaseModels choices={choices} phase={rec?.status === 'review' ? 'review' : 'implement'} client={d.name} />

      <Card title="Compiler check" actions={<Chip status={check.ok ? 'success' : 'danger'}>{check.ok ? 'Compiles' : `${check.errors.length} problem${check.errors.length > 1 ? 's' : ''}`}</Chip>}>
        {check.errors.length > 0 && <ul style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{check.errors.map((e: any, i: number) => <li key={i}>{e.text}{e.hint && <span className="muted"> {e.hint}</span>}</li>)}</ul>}
        {check.warnings.length > 0 && <ul className="muted" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{check.warnings.map((e: any, i: number) => <li key={i}>{e.text}</li>)}</ul>}
        {check.ok && check.warnings.length === 0 && <p className="muted">Every arrow, mapping and setting checks out against the component library.</p>}
        {!check.ok && check.needsCode.length > 0 && <p className="muted small">{check.needsCode.length} box{check.needsCode.length > 1 ? 'es need' : ' needs'} code. Build {check.needsCode.length > 1 ? 'them' : 'it'} below.</p>}
      </Card>

      {d.graph && <Canvas graph={d.graph} selected={sel} onSelect={setSel} history={history} layoutKey={`client:${tenantOf()}:${name}`} editing={{ onConnect: (from, port, to) => void ed.run({ op: 'connect', from, port, to }), selectedEdge: edge, onSelectEdge: setEdge, onAddBox: () => setAdding(true), onDeleteBoxes: (ids) => void deleteBoxes(ids), onDeleteEdge: (id) => void deleteEdge(id) }} drawer={drawer} />}
      {adding && <AddBoxDialog ed={ed} onClose={() => setAdding(false)} />}
      {d.graph && <CanvasEditor graph={d.graph} ir={d.ir} selectedBoxId={sel} ed={ed} selectedEdge={d.graph.edges.find((e: any) => e.id === edge)} onClearEdge={() => setEdge(null)} />}

      <Card id="build-it" title="Build the boxes that need code" actions={check.needsCode.length > 1 ? <Button size="sm" disabled={!!busy || !provider || rec?.status === 'running'} onClick={() => startBuild('all')}>Build all</Button> : undefined}>
        {check.needsCode.length === 0 ? <p className="muted">Nothing needs code. Every box is a library component or was already built.</p> : (
          <>
            <p className="muted">The AI works in a sandboxed copy of this folder and sees the contract, the README, the test cases and the nearest library components. It cannot touch anything else. You see the diff, the type check and the tests before anything is copied back. Nothing is committed or pushed.</p>
            <p className="muted small">Before it writes code, the AI is asked once per box for extra test cases (normal, edge and bad input). That is one more call for each box. They are added to the box's <code>tests/cases.yaml</code>, marked as written by AI, and the code must pass them. Your own cases are not changed.</p>
            {!choices.routes.implement?.provider && <AskWith value={fallback} onChange={setProvider} />}
            <Field label="If the checks fail" help="The AI gets the failed checks and tries again in the same copy, until they pass. Each try is one more call to it.">
              <Select value={repairs} onChange={(e) => setRepairs(Number(e.target.value))}>
                <option value={0}>Do not try again</option>
                <option value={1}>Try again once</option>
                <option value={2}>Try again up to 2 times</option>
                <option value={3}>Try again up to 3 times</option>
              </Select>
            </Field>
            <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
              {check.needsCode.map((n: any) => (
                <div key={n.nodeId} className="list-item"><span className="col" style={{ gap: 0 }}><b>{n.label ?? n.nodeId}</b><span className="small muted"><code>{n.use}</code></span></span><Button size="sm" variant="primary" disabled={!!busy || !provider || rec?.status === 'running'} onClick={() => startBuild([n.nodeId])}>Build it</Button></div>
              ))}
            </div>
          </>
        )}
        {rec && (
          <div className="col" style={{ marginTop: 'var(--s2)' }} aria-live="polite">
            <div className="card-head"><h3>Build {rec.id.slice(-5)} with {rec.provider}</h3><Chip status={rec.status === 'review' ? 'accent' : rec.status === 'accepted' ? 'success' : rec.status === 'failed' ? 'danger' : 'warning'}>{rec.status === 'review' ? 'Ready for your review' : rec.status}</Chip></div>
            {rec.status === 'running' && <div className="row muted"><Spinner /> {attempts.length === 0 ? 'Asking for extra test cases before any code is written.' : attempts.length > 1 ? `Some checks failed, so the AI is fixing them (attempt ${attempts.length} of ${rec.repairs + 1}).` : 'Working in a sandboxed copy. This can take a few minutes.'}</div>}
            {rec.error && <Notice tone="bad">{rec.error}</Notice>}
            {rec.summary && <p>{rec.summary}</p>}
            {rec.status !== 'running' && <p className="small muted">{usageText(rec)}</p>}
            {attempts.length > 1 && (
              <>
                <h4>Attempts</h4>
                {attempts.map((a: any) => {
                  const bad = a.checks.filter((k: any) => k.status === 'fail').length
                  return (
                    <details key={a.n}>
                      <summary>Attempt {a.n} <Chip status={a.error || bad ? 'danger' : a.finishedAt ? 'success' : 'warning'}>{a.error ? 'the AI stopped with an error' : !a.finishedAt ? 'working' : bad ? `${bad} failed` : 'no failed checks'}</Chip></summary>
                      {a.error && <p className="small">{a.error}</p>}
                      {a.summary && <p className="small">{a.summary}</p>}
                      {(a.finishedAt || a.error) && <p className="small muted">{usageText({ provider: rec.provider, usage: a.usage })}</p>}
                      <Checks list={a.checks} />
                    </details>
                  )
                })}
                {checked && <h4>Checks after attempt {checked.n}</h4>}
              </>
            )}
            {rec.status !== 'running' && tests.counts && <p><b>Test cases:</b> {tests.counts}</p>}
            <Checks list={rec.checks} />
            {rec.status !== 'running' && tests.untested.length > 0 && <Notice tone="warn"><b>Stays untested:</b><ul style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{tests.untested.map((t, i) => <li key={i}>{t}</li>)}</ul></Notice>}
            {untested.length > 0 && <Notice tone="warn"><b>Not tested:</b> {names(untested)}. {untested.length === 1 ? 'This check' : 'These checks'} did not run, so {untested.length === 1 ? 'it has' : 'they have'} not passed.</Notice>}
            {rec.override && <Notice tone="warn"><b>Accepted with failed checks</b> ({names(rec.override.failed)}){rec.override.by ? ` by ${rec.override.by}` : ''}. Reason: {rec.override.reason}</Notice>}
            {rec.changes.map((f: any) => <details key={f.path} open={rec.status === 'review'}><summary><code>{f.path}</code> <Chip status={f.allowed ? undefined : 'danger'}>{f.allowed ? f.kind : 'outside the box, will not be accepted'}</Chip></summary><Diff text={f.diff} /></details>)}
            {rec.status === 'accepted' && proj.data?.enabled && rec.accepted?.length > 0 && <div className="row"><Button variant="primary" onClick={() => setCommitting(true)}>Commit these changes</Button><span className="small muted">Commits only the {rec.accepted.length} accepted file{rec.accepted.length === 1 ? '' : 's'}, under your own git identity. Nothing is pushed.</span></div>}
            {committing && rec.accepted && <CommitDialog files={rec.accepted.map((p: string) => ({ path: `clients/${tenantOf()}/${d.name}/${p}` }))} initial={rec.accepted.map((p: string) => `clients/${tenantOf()}/${d.name}/${p}`)} identity={proj.data?.git.identity ?? {}} defaultMessage={`Add ${rec.boxes.join(', ')} for ${d.name}`} onClose={() => setCommitting(false)} onDone={() => { setCommitting(false); toast('Committed. Nothing was pushed.') }} />}
            {rec.status === 'review' && <>
              <Button onClick={() => void askReview()} disabled={!!busy || !reviewer.provider} loading={busy === 'review'}>Request AI review</Button>
              {review?.id === rec.id && review && <div><b>Advisory review · {review.provider} / {review.model || 'configured model'}</b><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{review.text}</p></div>}
            </>}
            {rec.status === 'review' && failed.length > 0 && (
              <>
                <Notice tone="bad"><b>{failed.length === 1 ? 'A check failed' : `${failed.length} checks failed`}:</b> {names(failed)}. Reject the build, or say why it is all right to accept it. The reason is saved with the build.</Notice>
                <Field label="Why accept it anyway?"><Textarea rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
              </>
            )}
            {rec.status === 'review' && <div className="row">{failed.length > 0 ? <Button variant="danger" loading={busy === 'accept'} disabled={!!busy || !reason.trim()} onClick={() => decide('accept')}>Accept anyway</Button> : <Button variant="primary" loading={busy === 'accept'} disabled={!!busy} onClick={() => decide('accept')}>Accept the changes</Button>}<Button disabled={!!busy} onClick={() => decide('reject')}>Reject</Button><span className="small muted">Accepting copies the files into <code>clients/{tenantOf()}/{d.name}</code>. Files outside the boxes are never copied. Review them, then commit when you are happy.</span></div>}
          </div>
        )}
      </Card>

      <DataTables key={name} name={name} owner={owner} />

      {d.workflow && d.check.ok && <RunTest workflow={d.workflow} title="Run a test" refresh={deploys} />}

      <div className="split">
        <Card title="Files" flush>
          <div className="list" role="region" aria-label="Files" tabIndex={0} style={{ maxHeight: 480, overflowY: 'auto' }}>{d.files.map((f: string) => <button key={f} className="list-item" onClick={() => setFile(f)} style={{ minHeight: 44 }}><code>{f}</code></button>)}</div>
        </Card>
        <Card title="Connections it asks for">
          {d.connections.length === 0 ? <p className="muted">None.</p> : <div className="row">{d.connections.map((x: any) => (x.connected ? <Chip key={x.name} status="success">{x.name}: connected</Chip> : <a key={x.name} href="#/connections" title="Set it up on Connections"><Chip status="warning">{x.name}: placeholder</Chip></a>))}</div>}
          <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
            <h2 style={{ margin: 0 }}>Test cases</h2>
            <Button size="sm" icon="plus" onClick={() => setAddingCase(true)}>Add test case</Button>
          </div>
          {d.cases.length === 0 ? <p className="muted">None yet. Use Run a test above to add the blueprint's samples, or add one here.</p> : <div className="col" role="region" aria-label="Test cases" tabIndex={0} style={{ maxHeight: 400, overflowY: 'auto' }}>{d.cases.map((t: any, i: number) => <div key={i} style={{ overflowWrap: 'anywhere', flexShrink: 0 }}><b>{t.name}</b><Expected expect={t.expect} /></div>)}</div>}
        </Card>
      </div>
      {conflicts.length > 0 && <PromptConflicts conflicts={conflicts} busy={busy === 'deploy'} onClose={() => { setConflicts([]); setAnswers({}) }} onChoose={(picked) => void deploy({ ...answers, ...picked })} />}
      {addingCase && <AddCaseDialog name={name} onClose={() => setAddingCase(false)} onSaved={() => { setAddingCase(false); c.reload() }} />}
      {file && <FileView name={name} path={file} onClose={() => setFile(null)} />}
    </>
  )
}

/** What a test case expects, in words: the plain sentence, the status, the boxes in order and the checked outputs. */
function Expected({ expect: e }: { expect: any }) {
  if (e === undefined || e === null) return null
  if (typeof e !== 'object' || Array.isArray(e)) return <div className="small muted">{typeof e === 'string' ? e : JSON.stringify(e)}</div>
  const { status, text, path, outputs, ...rest } = e
  const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v))
  const checks = Object.entries({ ...(outputs && typeof outputs === 'object' ? outputs : {}), ...rest })
  return (
    <div className="small muted">
      {text && <div>{show(text)}</div>}
      {status && <div>Ends: {show(status)}</div>}
      {path && <div>Path: {Array.isArray(path) ? path.join(' → ') : show(path)}</div>}
      {checks.length > 0 && <div>Checks: {checks.map(([k, v]) => `${k} = ${show(v)}`).join(', ')}</div>}
    </div>
  )
}

function Checks({ list }: { list: any[] }) {
  if (!list.length) return null
  return <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>{list.map((k, i) => <div key={i} className="list-item"><span className="col" style={{ gap: 0 }}><span className="row"><b>{k.name}</b>{k.testCase === 'ai' && <Chip>AI-written</Chip>}</span><span className="small muted" style={{ whiteSpace: 'pre-wrap' }}>{k.detail}</span></span><Chip status={chk(k.status)}>{k.status === 'not run' ? 'not tested' : k.status}</Chip></div>)}</div>
}

function AddCaseDialog({ name, onClose, onSaved }: { name: string; onClose: () => void; onSaved: () => void }) {
  const [caseName, setCaseName] = useState('')
  const [inputJson, setInputJson] = useState('{\n  "subject": "",\n  "body": ""\n}')
  const [expectText, setExpectText] = useState('finished')
  const [busy, setBusy] = useState(false)
  const save = async () => {
    let input: Record<string, unknown>
    try {
      const parsed = JSON.parse(inputJson)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return toast('Input must be a JSON object.', true)
      input = parsed as Record<string, unknown>
    } catch (e) {
      return toast(`Invalid input JSON: ${(e as Error).message}`, true)
    }
    setBusy(true)
    try {
      const r = await POST<{ replaced: boolean }>(`/api/clients/${name}/cases`, { name: caseName.trim(), input, ...(expectText.trim() ? { expect: expectText.trim() } : {}) })
      toast(r.replaced ? 'Test case updated in tests/cases.yaml.' : 'Test case added to tests/cases.yaml.')
      onSaved()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Add test case" description="Saves a sample input to tests/cases.yaml so you can run and verify determinism." onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" loading={busy} disabled={!caseName.trim()} onClick={save}>Save test case</Button></>}>
      <div className="col">
        <Field label="Case name"><Input type="text" value={caseName} onChange={(e) => setCaseName(e.target.value)} placeholder="Clean order email" /></Field>
        <Field label="Expected outcome" help="e.g. finished, waiting, or a short description."><Input type="text" value={expectText} onChange={(e) => setExpectText(e.target.value)} /></Field>
        <Field label="Trigger input (JSON)"><Textarea className="mono" rows={7} value={inputJson} onChange={(e) => setInputJson(e.target.value)} spellCheck={false} /></Field>
      </div>
    </Dialog>
  )
}

function FileView({ name, path, onClose }: { name: string; path: string; onClose: () => void }) {
  const dialog = useDialog<HTMLElement>({ modal: false })
  const f = useGet<{ content: string }>(`/api/clients/${name}/file?path=${encodeURIComponent(path)}`)
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.modal') && onClose()
    addEventListener('keydown', k)
    return () => removeEventListener('keydown', k)
  }, [onClose])
  return (
    <aside ref={dialog} className="drawer" role="dialog" aria-label={path}>
      <div className="dhead"><code>{path}</code><IconButton icon="x" label="Close" onClick={onClose} autoFocus /></div>
      <div className="dbody">{f.error ? <Notice tone="bad">{f.error}</Notice> : !f.data ? <Loading /> : <pre className="json" style={{ maxHeight: 'none' }} tabIndex={0}>{f.data.content}</pre>}</div>
    </aside>
  )
}
