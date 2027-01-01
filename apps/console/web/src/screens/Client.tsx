import { useEffect, useState } from 'react'
import { POST, getTenant, useGet } from '../api'
import { browserShell } from '../browser-shell'
import { AskWith } from '../AskWith'
import { PhaseModels, usePhaseModels } from '../PhaseModels'
import { usageText } from '../usage'
import { testSummary } from '../tests-text'
import { Button, Chip, Diff, Field, Notice, Select, Spinner, Textarea, confirmDialog, toast } from '../ui'
import { CommitDialog, type ProjectsInfo } from './Projects'
import { TeamHandoff } from './TeamHandoff'
import { WorkflowPage } from '../workflow/WorkflowPage'

const tenantOf = () => getTenant()
const chk = (s: string): 'success' | 'danger' | undefined => (s === 'pass' ? 'success' : s === 'fail' ? 'danger' : undefined)

/** A workflow by the name of its folder on this computer. */
export function Client({ name, owner }: { name: string; owner: boolean }) {
  return <WorkflowPage folder={name} owner={owner} />
}

/** Build missing step code from the Code tab, with phase-specific models, checks, review and explicit acceptance. */
export function BuildSteps({ d, proj, onChange }: { d: any; proj?: ProjectsInfo; onChange: () => void }) {
  const name: string = d.name
  const check = d.check
  const choices = usePhaseModels()
  const [fallback, setProvider] = useState<string | null>(null)
  const implementation = choices.pick('implement', fallback)
  const provider = implementation.provider
  const [review, setReview] = useState<{ id: string; text: string; provider: string; model?: string }>()
  const [busy, setBusy] = useState<string | null>(null)
  const [buildId, setBuildId] = useState<string | null>(null)
  const build = useGet<any>(buildId ? `/api/builds/${buildId}` : null, { every: buildId ? 1500 : undefined })
  const [committing, setCommitting] = useState(false)
  const [reason, setReason] = useState('')
  const [repairs, setRepairs] = useState(2)

  useEffect(() => setReason(''), [buildId])
  useEffect(() => {
    const latest = d.builds?.[0]
    if (!buildId && latest && ['running', 'review'].includes(latest.status)) setBuildId(latest.id)
  }, [d.builds?.[0]?.id])

  const rec = build.data
  const reviewer = choices.pick('review', fallback ?? rec?.provider ?? provider)
  const failed: any[] = rec?.checks.filter((k: any) => k.status === 'fail') ?? []
  const untested: any[] = rec?.checks.filter((k: any) => k.status === 'not run' && !k.testCase) ?? []
  const tests = testSummary(rec ?? {})
  const names = (list: any[]) => list.map((k) => k.name).join(', ')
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
    if (a === 'reject' && !(await confirmDialog({ title: 'Throw this code away?', body: 'Nothing in your folder changes.', confirmLabel: 'Throw it away', tone: 'danger' }))) return
    setBusy(a)
    try {
      const r = await POST(`/api/builds/${buildId}/${a}`, a === 'accept' && failed.length ? { reason } : {})
      const broken = a === 'accept' ? r.loaded.failed : []
      if (broken.length) toast(`Accepted, but this code does not load: ${broken.map((f: any) => `${f.file}: ${f.error}`).join('; ')}`, true)
      else toast(a === 'accept' ? 'Added to your folder.' : 'Thrown away. Your folder is as it was.')
      build.reload()
      onChange()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(null)
    }
  }

  // writing and checking code needs a compiler and a program of its own
  if (browserShell()) return check.needsCode.length ? <Notice>{check.needsCode.length === 1 ? 'One step has' : `${check.needsCode.length} steps have`} no code yet: {check.needsCode.map((n: any) => n.label ?? n.nodeId).join(', ')}. Writing code needs the desktop app or your own server.</Notice> : null

  return <>
    {d.files?.includes('spec.json') && <TeamHandoff key={`${proj?.current?.key}/${tenantOf()}/${name}`} tenant={tenantOf()} name={name} project={proj?.current} />}
    {check.needsCode.length === 0 && !rec ? null : <section className="wf-build" id="build-it" aria-label="Steps without code">
      {check.needsCode.length > 0 && <PhaseModels choices={choices} phase={rec?.status === 'review' ? 'review' : 'implement'} client={name} />}
      {check.needsCode.length > 0 && rec?.status !== 'running' && rec?.status !== 'review' && <>
        <div className="row" style={{ justifyContent: 'space-between' }}>
          <h2>{check.needsCode.length === 1 ? 'One step has no code yet' : `${check.needsCode.length} steps have no code yet`}</h2>
          {check.needsCode.length > 1 && <Button size="sm" disabled={!!busy || !provider || rec?.status === 'running'} onClick={() => void startBuild('all')}>Write all</Button>}
        </div>
        <p className="muted small">The AI works on a copy of this folder and writes test examples too. You look at everything before it is added.</p>
        {!choices.routes.implement?.provider && <AskWith value={fallback} onChange={setProvider} />}
        <Field label="If the checks fail" help="Each try is one more call to the AI.">
          <Select value={repairs} onChange={(e) => setRepairs(Number(e.target.value))}>
            <option value={0}>Do not try again</option><option value={1}>Try again once</option><option value={2}>Try again up to 2 times</option><option value={3}>Try again up to 3 times</option>
          </Select>
        </Field>
        <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
          {check.needsCode.map((n: any) => <div key={n.nodeId} className="list-item"><span className="col" style={{ gap: 0 }}><b>{n.label ?? n.nodeId}</b><span className="small muted"><code>{n.use}</code></span></span><Button size="sm" variant={check.needsCode.length === 1 ? 'primary' : undefined} disabled={!!busy || !provider} onClick={() => void startBuild([n.nodeId])}>Write the code</Button></div>)}
        </div>
      </>}
      {rec && <div className="col" style={{ marginTop: 'var(--s2)' }} aria-live="polite">
        <div className="card-head"><h3>Build {rec.id.slice(-5)} with {rec.provider}</h3><Chip status={rec.status === 'review' ? 'accent' : rec.status === 'accepted' ? 'success' : rec.status === 'failed' ? 'danger' : 'warning'}>{rec.status === 'review' ? 'Ready for your review' : rec.status}</Chip></div>
        {rec.status === 'running' && <div className="row muted"><Spinner /> {attempts.length === 0 ? 'Asking for extra test cases before any code is written.' : attempts.length > 1 ? `Some checks failed, so the AI is fixing them (attempt ${attempts.length} of ${rec.repairs + 1}).` : 'Working in a sandboxed copy. This can take a few minutes.'}</div>}
        {rec.error && <Notice tone="bad">{rec.error}</Notice>}
        {rec.summary && <p>{rec.summary}</p>}
        {rec.status !== 'running' && <p className="small muted">{usageText(rec)}</p>}
        {attempts.length > 1 && <>{attempts.map((a: any) => <details key={a.n}><summary>Attempt {a.n} <Chip status={a.error || a.checks.some((k: any) => k.status === 'fail') ? 'danger' : a.finishedAt ? 'success' : 'warning'}>{a.error ? 'the AI stopped with an error' : !a.finishedAt ? 'working' : a.checks.some((k: any) => k.status === 'fail') ? 'checks failed' : 'no failed checks'}</Chip></summary>{a.error && <p className="small">{a.error}</p>}{a.summary && <p className="small">{a.summary}</p>}<p className="small muted">{usageText({ provider: rec.provider, usage: a.usage })}</p><Checks list={a.checks} /></details>)}{checked && <h4>Checks after attempt {checked.n}</h4>}</>}
        {rec.status !== 'running' && tests.counts && <p><b>Test cases:</b> {tests.counts}</p>}
        <Checks list={rec.checks} />
        {rec.status !== 'running' && tests.untested.length > 0 && <Notice tone="warn"><b>Stays untested:</b><ul style={{ margin: 0, paddingLeft: 'var(--s4)' }}>{tests.untested.map((t, i) => <li key={i}>{t}</li>)}</ul></Notice>}
        {untested.length > 0 && <Notice tone="warn"><b>Not tested:</b> {names(untested)}. These checks did not run, so they have not passed.</Notice>}
        {rec.override && <Notice tone="warn"><b>Accepted with failed checks</b> ({names(rec.override.failed)}){rec.override.by ? ` by ${rec.override.by}` : ''}. Reason: {rec.override.reason}</Notice>}
        {rec.changes.map((f: any) => <details key={f.path} open={rec.status === 'review'}><summary><code>{f.path}</code> <Chip status={f.allowed ? undefined : 'danger'}>{f.allowed ? f.kind : 'outside the step, will not be added'}</Chip></summary><Diff text={f.diff} /></details>)}
        {rec.status === 'accepted' && proj?.enabled && rec.accepted?.length > 0 && <div className="row"><Button variant="primary" onClick={() => setCommitting(true)}>Commit these changes</Button><span className="small muted">Commits only the {rec.accepted.length} accepted file{rec.accepted.length === 1 ? '' : 's'}, under your own git identity. Nothing is pushed.</span></div>}
        {committing && rec.accepted && <CommitDialog files={rec.accepted.map((p: string) => ({ path: `clients/${tenantOf()}/${name}/${p}` }))} initial={rec.accepted.map((p: string) => `clients/${tenantOf()}/${name}/${p}`)} identity={proj?.git.identity ?? {}} defaultMessage={`Add ${rec.boxes.join(', ')} for ${name}`} onClose={() => setCommitting(false)} onDone={() => { setCommitting(false); toast('Committed. Nothing was pushed.') }} />}
        {rec.status === 'review' && <><Button onClick={() => void askReview()} disabled={!!busy || !reviewer.provider} loading={busy === 'review'}>Request AI review</Button>{review && review.id === rec.id && <div><b>Advisory review · {review.provider} / {review.model || 'configured model'}</b><p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{review.text}</p></div>}</>}
        {rec.status === 'review' && failed.length > 0 && <><Notice tone="bad"><b>{failed.length === 1 ? 'A check failed' : `${failed.length} checks failed`}:</b> {names(failed)}. Reject the build, or say why it is all right to accept it. The reason is saved with the build.</Notice><Field label="Why accept it anyway?"><Textarea rows={3} maxLength={2000} value={reason} onChange={(e) => setReason(e.target.value)} /></Field></>}
        {rec.status === 'review' && <div className="row">{failed.length > 0 ? <Button variant="danger" loading={busy === 'accept'} disabled={!!busy || !reason.trim()} onClick={() => void decide('accept')}>Accept anyway</Button> : <Button variant="primary" loading={busy === 'accept'} disabled={!!busy} onClick={() => void decide('accept')}>Accept the changes</Button>}<Button disabled={!!busy} onClick={() => void decide('reject')}>Reject</Button><span className="small muted">Accepting copies the files into <code>clients/{tenantOf()}/{name}</code>. Files outside these steps are never copied.</span></div>}
      </div>}
    </section>}
  </>
}

function Checks({ list }: { list: any[] }) {
  if (!list.length) return null
  return <div className="list" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>{list.map((k, i) => <div key={i} className="list-item"><span className="col" style={{ gap: 0 }}><span className="row"><b>{k.name}</b>{k.testCase === 'ai' && <Chip>AI-written</Chip>}</span><span className="small muted" style={{ whiteSpace: 'pre-wrap' }}>{k.detail}</span></span><Chip status={chk(k.status)}>{k.status === 'not run' ? 'not tested' : k.status}</Chip></div>)}</div>
}

