import { useEffect, useMemo, useState } from 'react'
import { PUT, POST, getTenant, useGet, when } from '../api'
import { boxStats } from '../canvas-stats'
import { RunTest } from '../RunTest'
import { Canvas, type Graph } from '../Canvas'
import { VersionMetricsTable, type KeyMetrics } from './PromptMetrics'
import {
  Button, Card, Chip, DataTable, Diff, EmptyState, ErrorBox, Field, IconButton, KIND_LABEL, KindIcon, LinkButton, Loading, Notice, PageHeader, SegmentedControl, Skeleton, Tabs, Textarea, confirmDialog, toast, useDialog,
  type Column,
} from '../ui'

const usd = (n: number) => `$${(n ?? 0).toFixed(n < 1 ? 4 : 2)}`

export function Workflows() {
  const wf = useGet<any[]>('/v1/workflows')
  const clients = useGet<any[]>('/api/clients')
  const wfCols: Column<any>[] = [
    { key: 'name', header: 'Workflow', primary: true, sort: (w) => w.name, cell: (w) => w.name },
    { key: 'labels', header: 'Labels', cell: (w) => <span className="row">{Object.keys(w.labels).map((l) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l}</Chip>)}</span> },
    { key: 'runs', header: 'Runs', align: 'right', sort: (w) => w.summary.runs, cell: (w) => w.summary.runs },
    { key: 'ok', header: 'Success', align: 'right', sort: (w) => w.summary.successRate, cell: (w) => (w.summary.successRate === null ? <span className="muted">too few runs</span> : `${Math.round(w.summary.successRate * 100)}%`) },
    { key: 'cost', header: 'Cost', align: 'right', sort: (w) => w.summary.costUsd, cell: (w) => usd(w.summary.costUsd) },
  ]
  const clientCols: Column<any>[] = [
    { key: 'name', header: 'Folder', primary: true, sort: (c) => c.name, cell: (c) => c.name },
    { key: 'wf', header: 'Workflow', secondary: true, sort: (c) => c.workflow, cell: (c) => c.workflow },
    { key: 'boxes', header: 'Boxes', align: 'right', sort: (c) => c.boxes, cell: (c) => c.boxes },
    { key: 'state', header: 'State', cell: (c) => <span className="row">{c.ok ? <Chip status="success">Compiles</Chip> : <Chip status="danger">{c.errors} problem{c.errors > 1 ? 's' : ''}</Chip>}{c.needsCode > 0 && <Chip status="warning">{c.needsCode} need code</Chip>}</span> },
  ]
  return (
    <>
      <PageHeader title="Workflows" description="Everything this workspace runs, and the client folders Ask AI has written." actions={<LinkButton variant="primary" href="#/ask" icon="sparkles">Ask AI to build one</LinkButton>} />
      <Card title="Deployed workflows" description="Open one to see its boxes, prompts and recent results." flush>
        {!wf.data ? <Loading what="workflows" /> : (
          <DataTable caption="Deployed workflows" columns={wfCols} rows={wf.data} rowKey={(w) => w.name} rowHref={(w) => `#/workflow/${w.name}`}
            empty={<EmptyState icon="workflow" title="No workflow is deployed" action={<LinkButton variant="primary" size="sm" href="#/ask">Ask AI to build one</LinkButton>}>A deployed workflow is a client folder that was deployed as a draft. Finish an interview, generate the files, then deploy from the client folder.</EmptyState>} />
        )}
      </Card>
      <Card title="Client folders" description={<>Written by Ask AI into <code>clients/</code>. They are plain files you can commit.</>} flush>
        {!clients.data ? <Loading what="client folders" /> : (
          <DataTable caption="Client folders" columns={clientCols} rows={clients.data} rowKey={(c) => c.name} rowHref={(c) => `#/clients/${c.name}`}
            empty={<EmptyState icon="folder" title="No client folder yet" action={<LinkButton size="sm" href="#/ask">Go to Ask AI</LinkButton>}>A client folder holds the files of one workflow. It appears when you press Generate at the end of an interview.</EmptyState>} />
        )}
      </Card>
    </>
  )
}

const typeText = (s: any): string => {
  if (!s || typeof s !== 'object') return 'any'
  if (s.enum) return s.enum.map((x: unknown) => JSON.stringify(x)).join(' | ')
  if (s.type === 'array') return `list of ${typeText(s.items)}`
  if (s.type === 'object' && s.properties) return `{ ${Object.keys(s.properties).join(', ')} }`
  if (Array.isArray(s.anyOf)) return s.anyOf.map(typeText).join(' | ')
  return s.type ?? 'any'
}
export const fieldRows = (schema: any) => Object.entries<any>(schema?.properties ?? {}).map(([name, s]) => ({ name, type: typeText(s), required: (schema.required ?? []).includes(name), note: s.description as string | undefined }))

function FieldTable({ schema }: { schema: any }) {
  const rows = fieldRows(schema)
  if (!rows.length) return <span className="muted small">No fields.</span>
  return (
    <div className="scroll-x" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
      <table>
        <thead><tr><th>Field</th><th>Type</th><th>Notes</th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.name}><td><code>{r.name}</code></td><td>{r.type}{r.required ? '' : ', optional'}</td><td className="muted">{r.note}</td></tr>)}</tbody>
      </table>
    </div>
  )
}

type DTab = 'prompt' | 'tools' | 'output' | 'behaviour' | 'code' | 'history' | 'extra'

/**
 * The inspector drawer for one box: Prompt, Tools, Output, Behaviour, Code and History. Read only except the prompt (a new
 * version) and, for a client's own box, the code. A page can add a tab of its own (`extra`) for what belongs to that page.
 */
export function BoxDrawer({ id, ir, onClose, extra, extraLabel = 'This run', extraFirst }: { id: string; ir: any; onClose: () => void; /** A tab of its own for what belongs to the page that opened the drawer (a run's result, a delete button). */ extra?: React.ReactNode; extraLabel?: string; extraFirst?: boolean }) {
  const dialog = useDialog<HTMLElement>({ modal: false })
  const comps = useGet<any[]>('/v1/components')
  const [tab, setTab] = useState<DTab>(extra && extraFirst ? 'extra' : 'behaviour')
  const [touched, setTouched] = useState(false)
  const node = ir.nodes[id]
  const comp = comps.data?.find((c) => c.name === node.use)
  const promptKeys: string[] = [...new Set<string>([...(typeof node.config?.prompt === 'string' ? [node.config.prompt] : []), ...(comp?.prompts ?? [])])]
  const tabs: [DTab, string][] = [...(extra ? ([['extra', extraLabel]] as [DTab, string][]) : []), ['prompt', 'Prompt'], ['tools', 'Tools'], ['output', 'Output'], ['behaviour', 'Behaviour'], ['code', 'Code'], ['history', 'History']]
  // open on the prompt when the box has one, unless the person already chose a tab
  useEffect(() => { if (!touched && !(extra && extraFirst) && promptKeys.length) setTab('prompt') }, [comps.data])
  useEffect(() => {
    const f = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.modal') && onClose()
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [onClose])
  const choose = (t: DTab) => { setTouched(true); setTab(t) }
  return (
    <aside ref={dialog} className="drawer" role="dialog" aria-label={`Box: ${node.label ?? id}`}>
      <div className="dhead">
        <div className="row" style={{ flexWrap: 'nowrap', minWidth: 0 }}>
          <span className="box-tile" style={{ width: 32, height: 32 }}><KindIcon kind={comp?.kind ?? 'code'} size={17} /></span>
          <div className="col" style={{ gap: 0, minWidth: 0 }}>
            <b style={{ overflowWrap: 'anywhere' }}>{node.label ?? id}</b>
            <span className="small muted"><code>{node.use}</code></span>
          </div>
        </div>
        <IconButton icon="x" label="Close" onClick={onClose} autoFocus />
      </div>
      <div className="dbody">
        <Tabs tabs={tabs} value={tab} onChange={choose} label="Box details" />
        {tab === 'extra' && extra}
        {!comp && comps.data && <Notice tone="warn">This box points at <code>{node.use}</code>, which is not built yet. Use Build it on its client folder.</Notice>}
        {tab === 'behaviour' && (
          <div className="col">
            <h3>Kind</h3><span>{comp ? KIND_LABEL[comp.kind] ?? comp.kind : 'Not built yet'}{comp?.description ? `. ${comp.description}` : ''}</span>
            {Object.keys(node.config ?? {}).length > 0 && <><h3>Settings in this workflow</h3><pre className="json">{JSON.stringify(node.config, null, 2)}</pre></>}
            {node.over && <><h3>Repeats over</h3><code>{node.over}</code></>}
            {comp?.ports && comp.ports.length > 1 && <><h3>Exits</h3><div className="row">{comp.ports.map((p: string) => <Chip key={p}>{p}</Chip>)}</div></>}
            {comp?.portsFromConfig && <p className="muted small">Exits come from the classes in the settings.</p>}
            <p className="muted small">Prompts and the code of a client's own box are edited in their tabs. Boxes and arrows are edited in the client folder.</p>
          </div>
        )}
        {tab === 'output' && (
          <div className="col">
            <h3>What it receives</h3>
            {Object.keys(node.in ?? {}).length > 0 && <pre className="json">{Object.entries(node.in).map(([k, v]) => `${k}  <-  ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n')}</pre>}
            {comp ? <FieldTable schema={comp.input} /> : <span className="muted small">Known once the component is built. The contract is in its folder.</span>}
            <h3>What it returns</h3>
            {comp ? <FieldTable schema={comp.output} /> : <span className="muted small">Known once the component is built.</span>}
          </div>
        )}
        {tab === 'prompt' && (promptKeys.length ? promptKeys.map((k) => <PromptEditor key={k} k={k} />) : <p className="muted">This box does not use a prompt.</p>)}
        {tab === 'tools' && (
          <div className="col">
            {(comp?.tools ?? []).length ? <><h3>Tools</h3><div className="row">{comp.tools.map((t: string) => <Chip key={t}>{t}</Chip>)}</div></> : <p className="muted">This box uses no tools.</p>}
            {(comp?.connections ?? []).length > 0 && <><h3>Connections it may use</h3><div className="row">{comp.connections.map((t: string) => <Chip key={t}>{t}</Chip>)}</div></>}
            {node.config?.connection && <><h3>Connection in this workflow</h3><Chip>{node.config.connection}</Chip></>}
          </div>
        )}
        {tab === 'code' && <CodeTab name={node.use} />}
        {tab === 'history' && <HistoryTab workflow={ir.workflow} nodeId={id} promptKeys={promptKeys} />}
      </div>
    </aside>
  )
}

/** Prompt versions and the recent visits of one box, so a change can be tied to what happened after it. */
function HistoryTab({ workflow, nodeId, promptKeys }: { workflow?: string; nodeId: string; promptKeys: string[] }) {
  const visits = useGet<any[]>(workflow ? `/v1/workflows/${encodeURIComponent(workflow)}/boxes/${encodeURIComponent(nodeId)}/runs?limit=15` : null)
  return (
    <div className="col" style={{ gap: 'var(--s4)' }}>
      {promptKeys.map((k) => <PromptVersions key={k} k={k} workflow={workflow} />)}
      <div className="col">
        <h3>Recent runs of this box</h3>
        {!workflow ? <p className="muted small">This workflow has no name yet, so there is no history.</p> : visits.error ? <Notice tone="warn">{visits.error}</Notice> : !visits.data ? <Skeleton h={48} /> : visits.data.length === 0 ? (
          <EmptyState icon="play" title="This box has not run yet">When a run reaches it, its result, time and cost are listed here.</EmptyState>
        ) : (
          <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
            {visits.data.map((v, i) => (
              <a key={i} className="list-item" href={`#/runs/${v.runId}`}>
                <span className="col" style={{ gap: 0 }}><span className="small">{when(v.startedAt)}</span><span className="small muted">{v.model ?? 'no model'} · {v.ms ?? 0} ms · {usd(Number(v.costUsd ?? 0))}</span></span>
                <Chip status={v.status === 'ok' || v.status === 'finished' ? 'success' : v.status === 'failed' ? 'danger' : 'warning'}>{v.status}{v.port && v.port !== 'default' ? `: ${v.port}` : ''}</Chip>
              </a>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

/** Every version of the box's prompt with what it did: runs, pass rate, retries, review corrections, tokens, cost and test score. */
function PromptVersions({ k, workflow }: { k: string; workflow?: string }) {
  const m = useGet<KeyMetrics>(`/v1/prompts/${encodeURIComponent(k)}/metrics${workflow ? `?workflow=${encodeURIComponent(workflow)}` : ''}`)
  if (m.error) return <Notice tone="warn">{m.error}</Notice>
  if (!m.data) return <Skeleton h={40} />
  return (
    <div className="col">
      <h3>Versions of <code>{k}</code></h3>
      <VersionMetricsTable k={k} versions={m.data.versions} compact />
      <span className="small muted">Pass rate: the box finished, did not hand the work to a person, and no review changed a field it produced. Live runs of this workflow only. Test score: the golden set on the first deployment that used the version. <a href={`#/prompts${workflow ? `?workflow=${encodeURIComponent(workflow)}` : ''}`}>All prompts</a></span>
    </div>
  )
}

interface Saved { file: string; before: string; changed: boolean; diff: string; checks: { name: string; status: string; detail: string }[]; load: { failed: { file: string; error: string }[] }; check: { ok: boolean; errors: { text: string }[] } }

/**
 * The Code tab. A client's own component can be edited: Save writes the file in the client folder, type checks it, runs its
 * cases and shows the diff. Nothing is committed or pushed. Library code is shared by every client, so it is read only.
 */
function CodeTab({ name }: { name: string }) {
  const src = useGet<{ file: string; origin: string; editable: boolean; content: string }>(`/api/components/source?name=${encodeURIComponent(name)}`)
  const [text, setText] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState<Saved>()
  if (src.error) return <Notice tone="warn">{src.error}</Notice>
  if (!src.data) return <Loading what="the code" />
  const d = src.data
  const shown = text ?? d.content
  const dirty = text !== undefined && text !== d.content
  const save = async (content: string, revert = false) => {
    setBusy(true)
    try {
      const r = await PUT<Saved>('/api/components/source', { name, content })
      setSaved(r)
      setText(content)
      src.reload()
      const bad = r.checks.some((x) => x.status === 'fail') || r.load.failed.length > 0
      toast(revert ? 'Reverted to the earlier version.' : bad ? 'Saved, but a check failed. See below.' : 'Saved to the client folder. Checks passed.', !revert && bad)
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  const bad = saved && (saved.checks.some((x) => x.status === 'fail') || saved.load.failed.length > 0)
  return (
    <div className="col">
      <span className="small muted"><code>{d.file}</code> ({d.origin}).{' '}
        {d.editable ? 'Saving writes this file, type checks it and runs its test cases. Nothing is committed or pushed. New runs use the saved code at once.' : 'Read only: library code is shared by every client. Change it in the repository with a pull request, or build a new component for one client from its client folder.'}
      </span>
      {d.editable ? (
        <>
          <Textarea className="mono code-edit" wrap="off" spellCheck={false} rows={22} value={shown} onChange={(e) => setText(e.target.value)} aria-label={`Code of ${name}`} />
          <div className="row">
            <Button variant="primary" disabled={!dirty} loading={busy} onClick={() => save(shown)}>{busy ? 'Checking' : 'Save to the client folder'}</Button>
            <Button disabled={busy || !dirty} onClick={() => { setText(undefined); setSaved(undefined) }}>Discard my changes</Button>
          </div>
        </>
      ) : <pre className="json" style={{ maxHeight: 'none' }} tabIndex={0}>{d.content}</pre>}
      {saved && (
        <div className="col" aria-live="polite">
          <Notice tone={bad ? 'bad' : saved.changed ? 'good' : undefined}>{saved.changed ? `Saved to ${saved.file}.` : 'Nothing changed.'}{bad ? ' A check failed, so fix it and save again, or go back to the earlier version.' : ''}</Notice>
          <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
            {saved.checks.map((k, i) => <div key={i} className="list-item"><span className="col" style={{ gap: 0 }}><b>{k.name}</b><span className="small muted" style={{ whiteSpace: 'pre-wrap' }}>{k.detail}</span></span><Chip status={k.status === 'pass' ? 'success' : k.status === 'fail' ? 'danger' : undefined}>{k.status}</Chip></div>)}
          </div>
          {saved.load.failed.map((f) => <Notice key={f.file} tone="bad">{f.file} could not be loaded: {f.error}</Notice>)}
          {!saved.check.ok && <Notice tone="bad">The workflow no longer compiles: {saved.check.errors.map((e) => e.text).join(' ')}</Notice>}
          {saved.diff && <details open><summary><b>What changed</b></summary><Diff text={saved.diff} /></details>}
          {saved.changed && <div className="row"><Button disabled={busy} onClick={() => save(saved.before, true)}>Go back to the version before this save</Button></div>}
        </div>
      )}
    </div>
  )
}

function PromptEditor({ k }: { k: string }) {
  const p = useGet<{ versions: any[] }>(`/v1/prompts/${encodeURIComponent(k)}`)
  const [text, setText] = useState<string>()
  const [busy, setBusy] = useState(false)
  const versions = p.data?.versions ?? []
  const shown = versions.find((v) => v.labels.includes('live')) ?? versions[0]
  useEffect(() => {
    if (shown && text === undefined) setText(shown.text)
  }, [shown?.id])
  if (p.error) return <Notice tone="warn">{p.error}</Notice>
  if (!p.data) return <Loading what="the prompt" />
  if (!versions.length) return <Notice tone="warn">The prompt <code>{k}</code> has no text yet. Deploy the client folder to add its first version.</Notice>
  const save = async () => {
    setBusy(true)
    try {
      const v = await POST(`/v1/prompts/${encodeURIComponent(k)}/versions`, { text, note: 'edited in the console' })
      toast(`Saved as version ${v.version}. It is not live until you make it live.`)
      p.reload()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(false)
    }
  }
  const live = async (version: number) => {
    const ok = await confirmDialog({ title: `Make version ${version} of ${k} live?`, body: 'New deployments will use this text. Runs that already started keep the version they began with. You can make an earlier version live again.', confirmLabel: 'Make it live' })
    if (!ok) return
    await PUT(`/v1/prompts/${encodeURIComponent(k)}/labels/live`, { version }).then(() => (toast(`Version ${version} is live for new deployments.`), p.reload()), (e) => toast((e as Error).message, true))
  }
  return (
    <div className="col">
      <div className="row" style={{ justifyContent: 'space-between' }}><h3>{k}</h3><span className="small muted">showing version {shown.version}{shown.labels.length ? ` (${shown.labels.join(', ')})` : ''}</span></div>
      <Field label="Prompt text" help="Saving makes a new version. A deployment picks it up when you deploy. Runs already started keep the version they began with."><Textarea className="mono" rows={12} value={text ?? ''} onChange={(e) => setText(e.target.value)} /></Field>
      <div className="row">
        <Button variant="primary" disabled={text === shown.text} loading={busy} onClick={save}>Save as a new version</Button>
        <Button disabled={shown.labels.includes('live')} onClick={() => live(shown.version)}>Make version {shown.version} live</Button>
      </div>
      <details><summary className="small muted">Load an earlier version into the box ({versions.length})</summary>
        <div className="list">{versions.map((v) => <div key={v.id} className="list-item"><span>v{v.version} <span className="small muted">{when(v.createdAt)} {v.createdBy ?? ''}</span></span><span className="row">{v.labels.map((l: string) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l}</Chip>)}<Button size="sm" onClick={() => setText(v.text)}>Load</Button></span></div>)}</div>
      </details>
    </div>
  )
}

export function Builder({ name }: { name: string }) {
  const [label, setLabel] = useState<string | null>(null)
  const wf = useGet<any>(`/v1/workflows/${name}`)
  const g = useGet<{ bundleId: string; graph: Graph; ir: any; check: any }>(label ? `/api/workflows/${name}/graph?label=${label}` : null)
  const mon = useGet<{ byBox: any[] }>(`/v1/monitoring/${encodeURIComponent(name)}`)
  const [sel, setSel] = useState<string | null>(null)
  const labels = Object.keys(wf.data?.labels ?? {})
  useEffect(() => {
    if (wf.data && !label) setLabel(labels.includes('live') ? 'live' : labels.includes('draft') ? 'draft' : labels[0] ?? null)
  }, [wf.data])
  const comps = useGet<any[]>('/v1/components')
  const clients = useGet<any[]>('/api/clients')
  const folder = clients.data?.find((c) => c.workflow === name)
  const stats = useMemo(() => boxStats(g.data?.ir, mon.data?.byBox), [g.data?.ir, mon.data?.byBox])
  const compCols: Column<any>[] = [
    { key: 'name', header: 'Component', primary: true, sort: (c) => c.name, cell: (c) => <code>{c.name}</code> },
    { key: 'kind', header: 'Kind', sort: (c) => c.kind, cell: (c) => <Chip>{KIND_LABEL[c.kind] ?? c.kind}</Chip> },
    { key: 'desc', header: 'What it does', secondary: true, cell: (c) => <span className="muted">{c.description}</span> },
  ]
  return (
    <>
      <PageHeader title={name} breadcrumbs={[{ label: 'Workflows', href: '#/workflows' }, { label: name }]} description={g.data ? `Deployment ${g.data.bundleId}` : undefined}
        actions={<>
          {labels.length === 1 && <Chip status={labels[0] === 'live' ? 'success' : undefined}>{labels[0]}</Chip>}
          {labels.length > 1 && <SegmentedControl label="Show the deployment labelled" value={label ?? labels[0]} options={labels.map((l) => ({ id: l, label: l }))} onChange={(l) => { setLabel(l); setSel(null) }} />}
          <LinkButton href={`#/runs?workflow=${name}`} icon="play">Runs</LinkButton>
          <LinkButton href={`#/deployments/${name}`} icon="rocket">Deployments</LinkButton>
        </>} />
      <ErrorBox error={g.error} onRetry={g.reload} />
      {!g.data ? <Skeleton h={420} /> : (
        <>
          {g.data.check.errors.length > 0 && <Notice tone="bad">The compiler found problems: {g.data.check.errors.map((e: any) => e.text).join(' ')}</Notice>}
          <Canvas graph={g.data.graph} stats={stats} selected={sel} onSelect={setSel} layoutKey={`wf:${getTenant()}:${name}:${label}`} drawer={sel && g.data.ir.nodes[sel] ? <BoxDrawer id={sel} ir={g.data.ir} onClose={() => setSel(null)} /> : null} />
          <p className="muted small">Click a box to see its prompt, tools, output, behaviour, code and history. Drag boxes to move them (Shift and drag selects several), press F for full screen.{' '}
            {folder ? <>Boxes and arrows are edited in the client folder: <a href={`#/clients/${folder.name}`}>open {folder.name}</a>.</> : 'This workflow has no client folder in this workspace, so its boxes and arrows cannot be edited here.'}
          </p>
        </>
      )}
      {wf.data && <RunTest workflow={name} choose title="Run a test" />}
      <Card title="Component library" description="What a box can be today. Boxes that do not fit are built from the client folder." flush>
        {!comps.data ? <Loading what="components" /> : <DataTable caption="Component library" columns={compCols} rows={comps.data} rowKey={(c) => c.name} defaultSort={{ key: 'kind', dir: 'asc' }} />}
      </Card>
    </>
  )
}

