import { useContext, useEffect, useState } from 'react'
import { Hosted, useGet, when } from '../api'
import { PromptEditor } from '../PromptEditor'
import { WorkflowPage } from '../workflow/WorkflowPage'
import { VersionMetricsTable, type KeyMetrics } from './PromptMetrics'
import { playgroundLink } from './Playground'
import {
  Button, Card, Chip, DataTable, EmptyState, IconButton, KIND_LABEL, KindIcon, LinkButton, Loading, Notice, PageHeader, Skeleton, Tabs, useDialog,
  type Column,
} from '../ui'

const usd = (n: number) => !n ? '$0' : `$${(n ?? 0).toFixed(n < 1 ? 4 : 2)}`

interface Row {
  key: string
  name: string
  href: string
  /** The name the workflow has when it runs; a folder can be called something else. */
  workflow: string
  labels: string[]
  summary?: { runs: number; successRate: number | null; costUsd: number }
  folder?: { needsCode: number; errors: number }
}
/** One row for each workflow, whether it is deployed, has files on this computer, or both. */
export function workflowRows(deployed: any[], folders: any[]): Row[] {
  const rows: Row[] = folders.map((f) => {
    const w = deployed.find((x) => x.name === f.workflow)
    return { key: `f:${f.name}`, name: f.name, href: `#/clients/${f.name}`, workflow: f.workflow ?? f.name, labels: Object.keys(w?.labels ?? {}), summary: w?.summary, folder: f }
  })
  const known = new Set(folders.map((f) => f.workflow))
  return [...rows, ...deployed.filter((w) => !known.has(w.name)).map((w) => ({ key: `w:${w.name}`, name: w.name, href: `#/workflow/${encodeURIComponent(w.name)}`, workflow: w.name, labels: Object.keys(w.labels), summary: w.summary }))]
    .sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0))
}
const labelWord = (l: string) => l.charAt(0).toUpperCase() + l.slice(1)

export function Workflows() {
  const hosted = useContext(Hosted)
  const wf = useGet<any[]>('/v1/workflows')
  const folders = useGet<any[]>(hosted ? null : '/api/clients')
  const cols: Column<Row>[] = [
    { key: 'name', header: 'Workflow', primary: true, sort: (w) => w.name, cell: (w) => w.name },
    {
      key: 'state', header: 'State', cell: (w) => (
        <span className="row">
          <span className="muted">{w.labels.length ? labelWord([...w.labels].sort((a, b) => Number(b === 'live') - Number(a === 'live')).join(', ')) : 'Not deployed'}</span>
          {!!w.folder?.needsCode && <Chip status="warning">{w.folder.needsCode === 1 ? 'One step needs code' : `${w.folder.needsCode} steps need code`}</Chip>}
          {!!w.folder?.errors && <Chip status="danger">{w.folder.errors === 1 ? 'One problem' : `${w.folder.errors} problems`}</Chip>}
        </span>
      ),
    },
    { key: 'runs', header: 'Runs', align: 'right', sort: (w) => w.summary?.runs ?? 0, cell: (w) => w.summary?.runs ?? 0 },
    { key: 'ok', header: 'Success', align: 'right', sort: (w) => w.summary?.successRate ?? null, cell: (w) => (w.summary?.successRate == null ? <span className="muted">Too few</span> : `${Math.round(w.summary.successRate * 100)}%`) },
    { key: 'cost', header: 'Cost', align: 'right', sort: (w) => w.summary?.costUsd ?? 0, cell: (w) => usd(w.summary?.costUsd ?? 0) },
  ]
  const ready = wf.data && (hosted || folders.data || folders.error)
  const rows = ready ? workflowRows(wf.data!, folders.data ?? []) : []
  const live = rows.filter((w) => w.labels.includes('live')).length
  const says = !ready ? null : !rows.length ? undefined : `${rows.length === 1 ? 'One workflow' : `${rows.length} workflows`}, ${live === rows.length ? (live === 1 ? 'and it is live' : 'all live') : `${live || 'none'} live`}.`
  return (
    <>
      <PageHeader title="Workflows" description={says} actions={hosted ? undefined : <LinkButton variant="primary" href="#/ask" icon="sparkles">Ask AI to build one</LinkButton>} />
      {folders.error && <Notice tone="warn">The folders on this computer could not be read. {folders.error}</Notice>}
      <Card flush>
        {!ready ? <Loading what="workflows" /> : (
          <DataTable caption="Workflows" columns={cols} rows={rows} rowKey={(w) => w.key} rowHref={(w) => w.href}
            actions={hosted ? undefined : (w) => (w.folder?.needsCode || w.folder?.errors ? null : <LinkButton size="sm" icon="play" href={playgroundLink(w.workflow)} aria-label={`Run ${w.name}`}>Run</LinkButton>)}
            empty={<EmptyState icon="workflow" title="No workflow yet">{hosted ? 'A workflow appears here once it has been deployed to this server.' : 'Tell Ask AI what you do by hand today, or start from a blueprint.'}</EmptyState>} />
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

type DTab = 'prompt' | 'tools' | 'output' | 'behaviour' | 'history' | 'extra'

/**
 * The inspector drawer for one box: Prompt, Tools, Output, Behaviour and History. Read only except the prompt (a new
 * version). A page can add a tab of its own (`extra`) for what belongs to that page.
 */
export function BoxDrawer({ id, ir, onClose, extra, extraLabel = 'This run', extraFirst, onCode }: { id: string; ir: any; onClose: () => void; /** Shows the files of the step on the page's own Code tab. */ onCode?: () => void; /** A tab of its own for what belongs to the page that opened the drawer (a run's result, a delete button). */ extra?: React.ReactNode; extraLabel?: string; extraFirst?: boolean }) {
  const dialog = useDialog<HTMLElement>({ modal: false })
  const comps = useGet<any[]>('/v1/components')
  const [tab, setTab] = useState<DTab>(extra && extraFirst ? 'extra' : 'behaviour')
  const [touched, setTouched] = useState(false)
  const node = ir.nodes[id]
  const comp = comps.data?.find((c) => c.name === node.use)
  const promptKeys: string[] = [...new Set<string>([...(typeof node.config?.prompt === 'string' ? [node.config.prompt] : []), ...(comp?.prompts ?? [])])]
  const tabs: [DTab, string][] = [...(extra ? ([['extra', extraLabel]] as [DTab, string][]) : []), ['prompt', 'Prompt'], ['tools', 'Tools'], ['output', 'Output'], ['behaviour', 'Behaviour'], ['history', 'History']]
  // open on the prompt when the box has one, unless the person already chose a tab
  useEffect(() => { if (!touched && !(extra && extraFirst) && promptKeys.length) setTab('prompt') }, [comps.data])
  useEffect(() => {
    const f = (e: KeyboardEvent) => e.key === 'Escape' && !document.querySelector('.modal') && onClose()
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [onClose])
  const choose = (t: DTab) => { setTouched(true); setTab(t) }
  return (
    <aside ref={dialog} className="drawer" role="dialog" aria-label={`Step: ${node.label ?? id}`}>
      <div className="dhead">
        <div className="row" style={{ flexWrap: 'nowrap', minWidth: 0 }}>
          <span className="box-tile" style={{ width: 32, height: 32 }}><KindIcon kind={comp?.kind ?? 'code'} size={17} /></span>
          <div className="col" style={{ gap: 0, minWidth: 0 }}>
            <b style={{ overflowWrap: 'anywhere' }}>{node.label ?? id}</b>
            <span className="small muted"><code>{node.use}</code></span>
          </div>
        </div>
        <span className="row" style={{ flexWrap: 'nowrap' }}>{onCode && <Button size="sm" icon="code" onClick={onCode}>Code</Button>}<IconButton icon="x" label="Close" onClick={onClose} /></span>
      </div>
      <div className="dbody">
        <Tabs tabs={tabs} value={tab} onChange={choose} label="Step details" />
        {tab === 'extra' && extra}
        {!comp && comps.data && <Notice tone="warn">This step points at <code>{node.use}</code>, which has no code yet.</Notice>}
        {tab === 'behaviour' && (
          <div className="col">
            <h3>Kind</h3><span>{comp ? KIND_LABEL[comp.kind] ?? comp.kind : 'Not built yet'}{comp?.description ? `. ${comp.description}` : ''}</span>
            {Object.keys(node.config ?? {}).length > 0 && <><h3>Settings in this workflow</h3><pre className="json">{JSON.stringify(node.config, null, 2)}</pre></>}
            {node.over && <><h3>Repeats over</h3><code>{node.over}</code></>}
            {comp?.ports && comp.ports.length > 1 && <><h3>Exits</h3><div className="row">{comp.ports.map((p: string) => <Chip key={p}>{p}</Chip>)}</div></>}
            {comp?.portsFromConfig && !comp.ports && <p className="muted small">Exits come from the classes in the settings.</p>}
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
        {tab === 'prompt' && (promptKeys.length ? promptKeys.map((k) => <PromptEditor key={k} k={k} />) : <p className="muted">This step does not use a prompt.</p>)}
        {tab === 'tools' && (
          <div className="col">
            {(comp?.tools ?? []).length ? <><h3>Tools</h3><div className="row">{comp.tools.map((t: string) => <Chip key={t}>{t}</Chip>)}</div></> : <p className="muted">This step uses no tools.</p>}
            {(comp?.connections ?? []).length > 0 && <><h3>Connections it may use</h3><div className="row">{comp.connections.map((t: string) => <Chip key={t}>{t}</Chip>)}</div></>}
            {node.config?.connection && <><h3>Connection in this workflow</h3><Chip>{node.config.connection}</Chip></>}
          </div>
        )}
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
        <h3>Recent runs of this step</h3>
        {!workflow ? <p className="muted small">This workflow has no name yet, so there is no history.</p> : visits.error ? <Notice tone="warn">{visits.error}</Notice> : !visits.data ? <Skeleton h={48} /> : visits.data.length === 0 ? (
          <EmptyState icon="play" title="This step has not run yet">When a run reaches it, its result, time and cost are listed here.</EmptyState>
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
      <span className="small muted">Pass rate: the step finished, did not hand the work to a person, and no review changed a field it produced. Live runs of this workflow in the last 90 days only. Test score: the golden set on the first deployment that used the version. <a href={`#/prompts${workflow ? `?workflow=${encodeURIComponent(workflow)}` : ''}`}>All prompts</a></span>
    </div>
  )
}

/** A workflow by its own name. When its files are on this computer it is the same page as the client folder. */
export function Builder({ name }: { name: string }) {
  const hosted = useContext(Hosted)
  const found = useGet<{ folder: string | null }>(hosted ? null : `/api/workflows/${encodeURIComponent(name)}/folder`)
  const me = useGet<{ memberships?: { role: string }[] }>('/v1/auth/me')
  if (!hosted && !found.data && !found.error) return <Loading what="the workflow" />
  return <WorkflowPage key={found.data?.folder ?? ''} folder={found.data?.folder ?? undefined} workflow={name} owner={!!me.data?.memberships?.some((m) => m.role === 'agency-owner')} />
}
