import { useState } from 'react'
import { POST, useGet } from '../api'
import { Button, Dialog, Field, Select, toast } from '../ui'
import { Async, Confirm, EmptyState, ScrollTable, Segmented, TextDiff, WorkflowSelect, ago, exact, pct, plural, useAct } from '../operate-ui'
import { QualityHead } from './QualityHead'
import { useWorkflowNames } from '../workflow-names'

interface Delta { caseId: string; name: string; baseline: number; candidate: number; diff: number }
interface Proposal { id: string; workflow: string; promptKey: string; status: 'pending' | 'approved' | 'rejected'; baseText: string; candidateText: string; rationale: string | null; cases: number; baselineScore: number | null; candidateScore: number | null; scoreDiff: number | null; details: Delta[]; createdVersion: number | null; createdBy: string | null; decidedBy: string | null; createdAt: string; decidedAt: string | null }

export function Proposals() {
  const { nameOf } = useWorkflowNames()
  const [status, setStatus] = useState<'pending' | 'all'>('pending')
  const list = useGet<Proposal[]>(`/v1/prompt-proposals${status === 'pending' ? '?status=pending' : ''}`)
  const pendingCount = useGet<Proposal[]>('/v1/prompt-proposals?status=pending')
  const { busy, act } = useAct(() => (list.reload(), pendingCount.reload()))
  const [open, setOpen] = useState<string>()
  const [asking, setAsking] = useState(false)
  const [deciding, setDeciding] = useState<{ p: Proposal; how: 'approve' | 'reject' }>()
  const waiting = pendingCount.data?.length
  const says = waiting === undefined ? undefined : waiting ? `${plural(waiting, 'rewrite')} of a prompt ${waiting === 1 ? 'waits' : 'wait'} for your decision. Approving one never puts it live by itself.` : 'No rewrite of a prompt waits for you.'
  return (
    <>
      <QualityHead tab="proposals" says={says} actions={<Button variant="primary" onClick={() => setAsking(true)}>Request a proposal</Button>} />
      {asking && <Request onClose={() => setAsking(false)} onMade={(id) => { setAsking(false); setStatus('pending'); setOpen(id); list.reload(); pendingCount.reload() }} />}
      <div><Segmented label="Show" value={status} onChange={setStatus} options={[{ value: 'pending', label: 'Waiting for you', count: pendingCount.data?.length }, { value: 'all', label: 'All' }]} /></div>
      <Async state={list} what="proposals" rows={4}>{() => list.data!.length === 0 ? (
        <EmptyState title={status === 'pending' ? 'Nothing is waiting for a decision' : 'No proposals yet'} action={<Button onClick={() => setAsking(true)}>Request a proposal</Button>}>A model rewrites a prompt that keeps getting something wrong, and both versions are tried on your test cases before you see it.</EmptyState>
      ) : (
        <ul className="ql" aria-label="Proposals">
          {list.data!.map((p) => {
            const d = Math.round((p.scoreDiff ?? 0) * 100)
            return (
              <li key={p.id}>
                <div className="ql-row">
                  <span className="ql-what">
                    <b>{p.rationale ?? 'The model gave no reason.'}</b>
                    <span className="small muted"><a href={`#/prompts/${encodeURIComponent(p.promptKey)}`}>{p.promptKey}</a> in {nameOf(p.workflow)}, <span title={exact(p.createdAt)}>{ago(p.createdAt)}</span></span>
                    {p.status === 'approved' && <span className="small muted">Approved by {p.decidedBy ?? 'someone'} {ago(p.decidedAt)}, saved as version {p.createdVersion}. To use it, deploy a draft with that version and make it live.</span>}
                    {p.status === 'rejected' && <span className="small muted">Rejected by {p.decidedBy ?? 'someone'} {ago(p.decidedAt)}.</span>}
                  </span>
                  {p.baselineScore !== null && p.candidateScore !== null && (
                    <span className="ql-num" data-bad={d < 0}>
                      <b className="op-num">{pct(p.candidateScore)} right, now {pct(p.baselineScore)}</b>
                      <span className="small muted">{d > 0 ? `${d} points better` : d < 0 ? `${-d} points worse` : 'No difference'} on {plural(p.cases, 'test case')}</span>
                    </span>
                  )}
                  <span className="row">
                    <Button size="sm" variant="quiet" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? undefined : p.id)}>{open === p.id ? 'Hide the wording' : 'Compare the wording'}</Button>
                    {p.status === 'pending' && <><Button size="sm" disabled={!!busy} onClick={() => setDeciding({ p, how: 'reject' })}>Reject</Button><Button size="sm" disabled={!!busy} onClick={() => setDeciding({ p, how: 'approve' })}>Approve</Button></>}
                  </span>
                </div>
                {open === p.id && (
                  <div className="ql-more">
                    <TextDiff a={p.baseText} b={p.candidateText} />
                    <ScrollTable label="Score per test case"><table className="op-table"><thead><tr><th>Test case</th><th className="r">Now</th><th className="r">Proposed</th></tr></thead><tbody>
                      {p.details.map((x) => <tr key={x.caseId}><td className="op-wrap">{x.name}</td><td className="r op-num">{pct(x.baseline)}</td><td className="r op-num"><span className={x.diff < 0 ? 'cx-bad' : ''}>{x.diff !== 0 ? <b>{pct(x.candidate)}</b> : pct(x.candidate)}</span></td></tr>)}
                    </tbody></table></ScrollTable>
                  </div>
                )}
              </li>
            )
          })}
        </ul>
      )}</Async>
      {deciding && (
        <Confirm title={deciding.how === 'approve' ? 'Approve this proposal?' : 'Reject this proposal?'} confirm={deciding.how === 'approve' ? 'Approve it' : 'Reject it'} danger={deciding.how === 'reject'} busy={busy === deciding.p.id} onCancel={() => setDeciding(undefined)}
          onConfirm={async () => { if (await act(deciding.p.id, () => POST(`/v1/prompt-proposals/${deciding.p.id}/${deciding.how}`, {}), deciding.how === 'approve' ? 'Saved as a new version of the prompt. It is not live yet.' : 'Rejected.')) setDeciding(undefined) }}>
          {deciding.how === 'approve' ? (
            <>
              <p>The new wording is saved as a new version of <b>{deciding.p.promptKey}</b> under the label <b>proposed</b>.{deciding.p.scoreDiff !== null && <> On your {plural(deciding.p.cases, 'test case')} it scored {pct(deciding.p.candidateScore)} against {pct(deciding.p.baselineScore)} now.</>}</p>
              <p className="small muted">Nothing goes live by this. A proposal can only be decided once.</p>
            </>
          ) : <p>The suggestion is kept in the list as rejected and nothing changes. A proposal can only be decided once.</p>}
        </Confirm>
      )}
    </>
  )
}

/** Ask for a proposal: which workflow, which prompt, and which model writes the suggestion. */
function Request({ onClose, onMade }: { onClose: () => void; onMade: (id: string) => void }) {
  const [workflow, setWorkflow] = useState('')
  const [key, setKey] = useState('')
  const [model, setModel] = useState('')
  const prompts = useGet<{ key: string; description?: string }[]>('/v1/prompts')
  const models = useGet<any[]>('/v1/models')
  const cases = useGet<any[]>(workflow ? `/v1/workflows/${workflow}/tests` : null)
  const [busy, setBusy] = useState(false)
  const n = cases.data?.length ?? 0
  const real = !!model && !model.startsWith('fake')
  const ready = !!workflow && n > 0 && !!key && !!model
  const send = async () => {
    setBusy(true)
    try { const r = await POST(`/v1/workflows/${workflow}/prompt-proposals`, { key, model }); toast(r.scoreDiff !== null && r.scoreDiff > 0 ? 'A proposal is ready and scores better.' : 'A proposal is ready. Check the score before approving.'); onMade(r.id) } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  return (
    <Dialog as="form" title="Request a proposal" description="A model reads what the prompt gets wrong and rewrites it. Your test cases then run on both." onClose={onClose} busy={busy} onSubmit={() => { if (ready) void send() }}
      footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button type="submit" variant="primary" loading={busy} disabled={!ready}>Request it</Button></>}>
      <div id="request" className="col" style={{ gap: 'var(--s3)' }}>
        <label className="field">Workflow<WorkflowSelect value={workflow} onChange={setWorkflow} /></label>
        {workflow && cases.data && n === 0 && <p className="small cx-warn">This workflow has no test cases, so a rewrite cannot be scored. <a href={`#/tests?workflow=${encodeURIComponent(workflow)}`}>Add some first</a>.</p>}
        <Field label="Prompt to improve"><Select value={key} onChange={(e) => setKey(e.target.value)}><option value="">Pick a prompt</option>{(prompts.data ?? []).map((p) => <option key={p.key}>{p.key}</option>)}</Select></Field>
        <Field label="Model that writes it"><Select value={model} onChange={(e) => setModel(e.target.value)}><option value="">Pick a model</option>{(models.data ?? []).map((m) => <option key={m.name} value={m.name}>{m.name}{m.name.startsWith('fake') ? ' (stand-in, free)' : ''}</option>)}</Select></Field>
        {ready && <p className="small muted">{plural(n, 'test case')} {n === 1 ? 'runs' : 'run'} twice, on the live version and with the new wording. Outside systems answer from the record, so nothing is written anywhere. Nothing changes until you approve it.</p>}
        {real && <div className="notice warn">{model} is a real model: writing the rewrite costs money, and so do the test runs if your steps use a real model.</div>}
      </div>
    </Dialog>
  )
}
