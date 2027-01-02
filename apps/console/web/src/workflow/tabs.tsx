import { Suspense, lazy, useState } from 'react'
import { POST, useGet } from '../api'
import { DataTables } from '../DataTables'
import { StatusPill, Tag, ago, dur, exact, usd, verOf } from '../operate-ui'
import { PromptEditor } from '../PromptEditor'
import { RunTest } from '../RunTest'
import { DownloadForServer } from '../ServerMove'
import { Button, Chip, Dialog, Field, Input, toast, DataTable, EmptyState, ErrorBox, KindIcon, LinkButton, Loading, type Column } from '../ui'
import { CaseDialog, Expected } from './cases'
import type { VersionRow } from './VersionFiles'

const VersionFiles = lazy(() => import('./VersionFiles'))

const NotDeployed = ({ what }: { what: string }) => <EmptyState icon="rocket" title="Not deployed yet">{what}</EmptyState>

/* ---------- prompts ---------- */

/** The prompts of the workflow, one at a time, with the step each belongs to. */
export function PromptsTab({ folder, ir: own, workflow, labels, pick, onPick }: { folder?: string; ir?: any; workflow?: string; labels: string[]; pick: string; onPick: (k: string) => void }) {
  const label = labels[0]
  const g = useGet<{ ir: any }>(!folder && workflow && label ? `/v1/workflows/${encodeURIComponent(workflow)}/graph?label=${label}` : null)
  const comps = useGet<any[]>('/v1/components')
  const ir = own ?? g.data?.ir
  if (!folder && !label) return <NotDeployed what="Its prompts are listed after the first deploy." />
  if (g.error) return <ErrorBox error={g.error} onRetry={g.reload} />
  if (!ir || !comps.data) return <Loading what="the prompts" />
  const list = new Map<string, { kind: string; steps: string[] }>()
  for (const [id, n] of Object.entries<any>(ir.nodes)) {
    const comp = comps.data.find((x) => x.name === n.use)
    const keys: string[] = typeof n.config?.prompt === 'string' ? [n.config.prompt] : (comp?.prompts ?? [])
    for (const k of keys) list.set(k, { kind: comp?.kind ?? 'agent', steps: [...(list.get(k)?.steps ?? []), n.label ?? id] })
  }
  const keys = [...list.keys()]
  if (!keys.length) return <EmptyState icon="sparkles" title="No step of this workflow uses a prompt" />
  const open = keys.includes(pick) ? pick : keys[0]
  return (
    <div className="wf-prompts">
      <nav className="wf-list" aria-label="Prompts">
        {keys.map((k) => (
          <button key={k} type="button" className="wf-row" aria-current={k === open || undefined} onClick={() => onPick(k)}>
            <KindIcon kind={list.get(k)!.kind} size={15} />
            <span className="wf-two"><span>{list.get(k)!.steps.join(', ')}</span><span className="wf-real">{k}</span></span>
          </button>
        ))}
      </nav>
      <div className="wf-prompt"><PromptEditor key={open} k={open} /></div>
    </div>
  )
}

/* ---------- tests ---------- */

export function TestsTab({ folder, d, workflow, ready, refresh, onRan, onSaved, deploy }: { deploy?: { run: () => void; busy: boolean }; folder?: string; d: any; workflow?: string; ready: boolean; deployed: boolean; refresh: number; onRan?: () => void; onSaved: () => void }) {
  const [open, setOpen] = useState<number | 'new'>()
  // the lists of samples are read again too: a changed case is what the next test starts from
  const [saves, setSaves] = useState(0)
  const steps = d?.ir?.nodes ?? {}
  return (
    <>
      {workflow && ready ? <RunTest workflow={workflow} choose title="Run a test" refresh={refresh + saves} onRan={onRan} deploy={deploy} /> : <EmptyState icon="flask" title="A test can run once the problems above are fixed" />}
      {folder && (
        <section className="col" aria-labelledby="wf-cases">
          <div className="wf-section"><h2 id="wf-cases">Test cases</h2><Button size="sm" icon="plus" onClick={() => setOpen('new')}>Add a test case</Button></div>
          {d.cases.length === 0 ? <p className="muted">None yet.</p> : <ul className="wf-cases">{d.cases.map((t: any, i: number) => <li key={i} className="wf-case"><div><b>{t.name}</b><Expected expect={t.expect} steps={steps} /></div><Button size="sm" aria-label={`Edit ${t.name}`} onClick={() => setOpen(i)}>Edit</Button></li>)}</ul>}
        </section>
      )}
      {open !== undefined && folder && <CaseDialog folder={folder} index={open === 'new' ? undefined : open} like={d.cases.length ? 0 : undefined} steps={steps} email={Object.values<any>(steps).some((n) => n.use === 'triggers/email')} onClose={() => setOpen(undefined)} onSaved={() => { setOpen(undefined); setSaves(saves + 1); onSaved() }} />}
    </>
  )
}

/* ---------- runs ---------- */

interface RunRow { id: string; status: string; mode: string; trigger: string | null; customer: string | null; costUsd: number; error: string | null; createdAt: string; durationMs: number | null; stoppedAt: string | null }
const RUN_COLS: Column<RunRow>[] = [
  { key: 'started', header: 'Started', primary: true, cell: (r) => <span title={exact(r.createdAt)}>{ago(r.createdAt)}{r.mode !== 'live' && <> <Tag>{r.mode}</Tag></>}</span> },
  { key: 'status', header: 'Result', cell: (r) => <StatusPill status={r.status} /> },
  { key: 'by', header: 'Started by', cell: (r) => r.trigger ?? <span className="muted">unknown</span> },
  { key: 'customer', header: 'Customer', cell: (r) => r.customer ?? <span className="muted">none</span> },
  { key: 'time', header: 'Time', align: 'right', cell: (r) => (r.status === 'queued' ? '-' : dur(r.durationMs)) },
  { key: 'cost', header: 'Cost', align: 'right', cell: (r) => usd(r.costUsd) },
  { key: 'where', header: 'Stopped at', secondary: true, cell: (r) => (r.status === 'failed' || r.status === 'waiting' ? <span title={r.error ?? undefined}>{r.stoppedAt ?? 'before the first step'}</span> : '') },
]

export function RunsTab({ workflow, deployed }: { workflow?: string; deployed: boolean }) {
  const q = encodeURIComponent(workflow ?? '')
  const list = useGet<{ items: RunRow[]; total: number }>(workflow && deployed ? `/v1/run-list?workflow=${q}&mode=live,test&limit=25` : null, { every: 5000 })
  if (!deployed) return <NotDeployed what="Its runs are listed here after the first one." />
  if (list.error && !list.data) return <ErrorBox error={list.error} onRetry={list.reload} />
  if (!list.data) return <Loading what="the runs" />
  return (
    <section className="card flush">
      <DataTable<RunRow> caption="Runs of this workflow" rows={list.data.items} rowKey={(r) => r.id} rowHref={(r) => `#/runs/${r.id}`} columns={RUN_COLS} empty={<EmptyState icon="play" title="No runs yet" />} />
      {list.data.total > list.data.items.length && <div className="wf-more"><LinkButton size="sm" href={`#/runs?workflow=${q}`}>All {list.data.total} runs</LinkButton></div>}
    </section>
  )
}

/* ---------- versions ---------- */

type VersionPick = { version?: string; with?: string }

/** The files a version runs with. On a server, where there is no folder, this is the Code tab. */
export function StoredCode({ workflow, deployed, version, against, onPick, onStep }: { workflow?: string; deployed: boolean; version: string; against: string; onPick: (v: VersionPick) => void; onStep: (id: string) => void }) {
  const v = useGet<{ bundles: VersionRow[] }>(workflow && deployed ? `/v1/workflows/${encodeURIComponent(workflow)}/deployments` : null)
  if (!deployed) return <NotDeployed what="Its files are listed here after the first deploy." />
  if (v.error && !v.data) return <ErrorBox error={v.error} onRetry={v.reload} />
  if (!v.data) return <Loading what="the files" />
  const all = v.data.bundles
  const pick = all.find((b) => b.id === version) ?? all.find((b) => b.labels.includes('live')) ?? all.find((b) => b.labels.includes('draft')) ?? all[0]
  if (!pick) return <NotDeployed what="Its files are listed here after the first deploy." />
  return <Suspense fallback={<Loading what="the files" />}><VersionFiles workflow={workflow!} versions={all} version={pick.id} against={all.some((b) => b.id === against && b.id !== pick.id) ? against : undefined} onPick={onPick} onStep={onStep} /></Suspense>
}

export function VersionsTab({ workflow, deployed, refresh, onOpen }: { workflow?: string; deployed: boolean; refresh: number; onOpen: (v: VersionPick) => void }) {
  const v = useGet<{ bundles: VersionRow[] }>(workflow && deployed ? `/v1/workflows/${encodeURIComponent(workflow)}/deployments?n=${refresh}` : null)
  if (!deployed) return <NotDeployed what="Every deploy makes a version, and each one is kept here." />
  if (v.error && !v.data) return <ErrorBox error={v.error} onRetry={v.reload} />
  if (!v.data) return <Loading what="the versions" />
  const next = (id: string) => v.data!.bundles[v.data!.bundles.findIndex((b) => b.id === id) + 1]?.id
  const cols: Column<VersionRow>[] = [
    { key: 'id', header: 'Version', primary: true, cell: (b) => <span title={b.id}>{verOf(v.data!.bundles, b.id)}</span> },
    { key: 'when', header: 'Deployed', cell: (b) => <span title={exact(b.createdAt)}>{ago(b.createdAt)}</span> },
    { key: 'labels', header: 'Used as', cell: (b) => <span className="row">{b.labels.map((l) => <Chip key={l} status={l === 'live' ? 'success' : undefined}>{l}</Chip>)}</span> },
    { key: 'by', header: 'By', cell: (b) => b.createdBy ?? <span className="muted">unknown</span> },
    { key: 'open', header: 'Files', align: 'right', cell: (b) => <span className="row wf-end">{next(b.id) && <Button size="sm" onClick={() => onOpen({ version: b.id, with: next(b.id) })}>What changed</Button>}<Button size="sm" onClick={() => onOpen({ version: b.id })}>See the files</Button></span> },
  ]
  return (
    <section className="col">
      <div className="card flush"><DataTable<VersionRow> caption="Versions of this workflow" rows={v.data.bundles} rowKey={(b) => b.id} columns={cols} /></div>
      <div className="row"><LinkButton href={`#/deployments/${encodeURIComponent(workflow!)}`} icon="rocket">Make a version live, or go back</LinkButton></div>
    </section>
  )
}

/* ---------- settings ---------- */

type Removal = { workflow: string; labels: string[]; blockers: string[]; revision: string }

function DeleteWorkflow({ target, deployedOnly = false }: { target: string; deployedOnly?: boolean }) {
  const [preview, setPreview] = useState<Removal>()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const url = `/api/clients/${encodeURIComponent(target)}/remove`
  const close = () => { setPreview(undefined); setName(''); setError('') }
  const remove = async () => {
    setBusy(true)
    setError('')
    try {
      if (!preview) setPreview(await POST<Removal>(url, { deployedOnly }))
      else {
        await POST(url, { deployedOnly, confirm: name, revision: preview.revision })
        toast('Workflow removed.')
        location.hash = '#/workflows'
      }
    } catch (e) { setError((e as Error).message) }
    finally { setBusy(false) }
  }
  return (
    <section className="col">
      <div className="wf-line">
        <div><h2>Delete workflow</h2><p className="small muted">Check schedules and dependencies before removing this workflow.</p></div>
        <Button variant="danger" disabled={busy} onClick={remove}>Delete workflow</Button>
      </div>
      {!preview && error && <ErrorBox error={error} />}
      {preview && <Dialog title={`Delete "${target}"?`} busy={busy} onClose={close}
        footer={<><Button autoFocus onClick={close}>Cancel</Button>
          <Button variant="danger" className="solid" disabled={!!preview.blockers.length || name !== target} loading={busy} onClick={remove}>Delete workflow</Button></>}>
        <div className="col">
          <p>Past runs, versions and shared data are retained.{!deployedOnly && ' Files move to the .removed folder in this workspace.'}</p>
          {!!preview.labels.length && <p role="alert">This takes {preview.workflow} offline ({preview.labels.join(', ')}). External callers will stop working.</p>}
          {preview.blockers.length ? <div role="alert"><b>Resolve these dependencies first</b><ul>{preview.blockers.map((reason, i) => <li key={i}>{reason}</li>)}</ul></div> :
            <Field label={`Type ${target} to confirm`}><Input value={name} onChange={(e) => setName(e.target.value)} /></Field>}
          {error && <ErrorBox error={error} />}
        </div>
      </Dialog>}
    </section>
  )
}

export function SettingsTab({ workflow, folder, d, owner, blocked }: { workflow?: string; folder?: string; d: any; owner: boolean; blocked?: string }) {
  if (!folder && workflow && owner) return <DeleteWorkflow key={workflow} target={workflow} deployedOnly />
  if (!folder) return <EmptyState icon="settings" title="Nothing to set here until the workflow has files on this computer" />
  const cannot = d.files.includes('tables.yaml') ? 'Its own data tables cannot be created on a server yet' : blocked
  return (
    <div className="wf-sections">
      <section className="col" aria-labelledby="wf-conn">
        <h2 id="wf-conn">Connections</h2>
        {d.connections.length === 0 ? <p className="muted">This workflow connects to nothing.</p> : (
          <ul className="wf-cases">{d.connections.map((x: any) => <li key={x.name} className="wf-line"><span><b>{x.name}</b>{x.purpose && <span className="muted"> {x.purpose}</span>}</span>{x.connected ? <Chip status="success">Connected</Chip> : <LinkButton size="sm" href="#/connections">Connect</LinkButton>}</li>)}</ul>
        )}
      </section>
      <DataTables name={folder} owner={owner} />
      {d.check.warnings.length > 0 && (
        <section className="col" aria-labelledby="wf-warn"><h2 id="wf-warn">Worth a look</h2><ul className="wf-problems">{d.check.warnings.map((e: any, i: number) => <li key={i}>{e.text}</li>)}</ul></section>
      )}
      {d.workflow && <section className="wf-line"><div><h2>Move it to your server</h2><span className="small muted">One file with the workflow, its prompts and its code. Import it on the server's Deployments page.</span></div><DownloadForServer name={folder} disabled={cannot} /></section>}
      {owner && <DeleteWorkflow key={folder} target={folder} />}
    </div>
  )
}
