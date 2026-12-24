import { useState } from 'react'
import { useGet } from '../api'
import { CopyButton, TextDiff, ago } from '../operate-ui'
import { ErrorBox, Loading, Notice } from '../ui'
import { CodeText, FileHead, FilesNav } from './CodePane'
import { firstFile, type FolderView, type WorkflowFile, type WorkflowStep } from './files'

export interface VersionRow { id: string; createdAt: string; createdBy: string | null; labels: string[] }
interface Stored { id: string; files: (Omit<WorkflowFile, 'size' | 'changedAt'> & { content: string })[]; steps: WorkflowStep[] }

const versionName = (v: VersionRow) => {
  const at = new Date(v.createdAt).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
  return `${v.labels.length ? `${v.labels.map((l) => l.charAt(0).toUpperCase() + l.slice(1)).join(', ')}, ` : ''}${at}`
}
const filesOf = (workflow: string, id?: string) => (id ? `/v1/workflows/${encodeURIComponent(workflow)}/deployments/${encodeURIComponent(id)}/files` : null)
/** Longer texts would freeze the page while the lines are compared. */
const TOO_LONG = 3000

function Difference({ path, a, b }: { path: string; a?: string; b?: string }) {
  if (a === undefined || b === undefined) return <><p className="wf-wait muted">{a === undefined ? 'New in this version.' : 'Not in this version any more.'}</p><CodeText path={path} text={(a ?? b)!} /></>
  if (Math.max(a.split('\n').length, b.split('\n').length) > TOO_LONG) return <p className="wf-wait muted">This file is too long to compare here.</p>
  return <div className="wf-diff"><TextDiff a={a} b={b} /></div>
}

/** The files a deployed version runs with, read only, and what is different from another version. */
export default function VersionFiles({ workflow, versions, version, against, onPick, onStep }: {
  workflow: string; versions: VersionRow[]; version: string; against?: string; onPick: (v: { version?: string; with?: string }) => void; onStep: (id: string) => void
}) {
  const one = useGet<Stored>(filesOf(workflow, version))
  const other = useGet<Stored>(filesOf(workflow, against))
  const [file, setFile] = useState<string>()
  const now = one.data?.id === version ? one.data : undefined
  const old = against && other.data?.id === against ? other.data : undefined
  const pick = (
    <div className="wf-pick">
      <label>Version <select value={version} onChange={(e) => onPick({ version: e.target.value, with: against === e.target.value ? undefined : against })}>{versions.map((v) => <option key={v.id} value={v.id} title={ago(v.createdAt)}>{versionName(v)}</option>)}</select></label>
      {versions.length > 1 && <label>Compare with <select value={against ?? ''} onChange={(e) => onPick({ version, with: e.target.value || undefined })}><option value="">Nothing</option>{versions.filter((v) => v.id !== version).map((v) => <option key={v.id} value={v.id}>{versionName(v)}</option>)}</select></label>}
    </div>
  )
  const error = one.error ?? (against ? other.error : undefined)
  if (error) return <div className="wf-code">{pick}<ErrorBox error={error} onRetry={() => { one.reload(); other.reload() }} /></div>
  if (!now || (against && !old)) return <div className="wf-code">{pick}<Loading what="the files" /></div>

  const before = new Map(old?.files.map((f) => [f.path, f]))
  const mine = new Map(now.files.map((f) => [f.path, f]))
  // with another version beside it, only what differs is listed
  const all = old ? [...now.files.filter((f) => before.get(f.path)?.content !== f.content), ...old.files.filter((f) => !mine.has(f.path))] : now.files
  const listed = new Set(all.map((f) => f.path))
  const steps = old ? now.steps.map((s) => ({ ...s, code: 'own' as const, files: s.files.filter((f) => listed.has(f)) })).filter((s) => s.files.length) : now.steps
  const view: FolderView = { name: workflow, workflow, folder: '', open: null, steps, files: all.map((f) => ({ ...f, size: f.content.length, changedAt: 0 })) }
  if (old && !all.length) return <div className="wf-code">{pick}<Notice>These two versions are the same.</Notice></div>
  const open = file && listed.has(file) ? file : old ? all[0].path : firstFile(view)
  const shown = all.find((f) => f.path === open)
  return (
    <div className="wf-code">
      {pick}
      <div className="wf-split">
        <FilesNav view={view} open={open} onOpen={setFile} plain />
        <section className="wf-file" id="wf-file" aria-label="File">
          {shown && (
            <>
              <FileHead path={shown.path} what={shown.what} steps={now.steps.filter((s) => shown.steps.includes(s.id))} onStep={onStep} actions={<CopyButton text={shown.content} />} />
              {old ? <Difference path={shown.path} a={before.get(shown.path)?.content} b={mine.get(shown.path)?.content} /> : <CodeText path={shown.path} text={shown.content} />}
            </>
          )}
        </section>
      </div>
    </div>
  )
}
