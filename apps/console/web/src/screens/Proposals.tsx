import { useState } from 'react'
import { POST, useGet } from '../api'
import { PageHead, Spinner, toast } from '../ui'
import { Async, Confirm, EmptyState, Meter, ScrollTable, Section, Segmented, Tag, TextDiff, WorkflowSelect, ago, exact, pct, plural, usd, useAct } from '../operate-ui'

interface Delta { caseId: string; name: string; baseline: number; candidate: number; diff: number }
interface Proposal { id: string; workflow: string; promptKey: string; status: 'pending' | 'approved' | 'rejected'; baseText: string; candidateText: string; rationale: string | null; cases: number; baselineScore: number | null; candidateScore: number | null; scoreDiff: number | null; details: Delta[]; createdVersion: number | null; createdBy: string | null; decidedBy: string | null; createdAt: string; decidedAt: string | null }

export function Proposals() {
  const [status, setStatus] = useState<'pending' | 'all'>('pending')
  const list = useGet<Proposal[]>(`/v1/prompt-proposals${status === 'pending' ? '?status=pending' : ''}`)
  const pendingCount = useGet<Proposal[]>('/v1/prompt-proposals?status=pending')
  const { busy, act } = useAct(() => (list.reload(), pendingCount.reload()))
  const [open, setOpen] = useState<string>()
  const [asking, setAsking] = useState(false)
  const [deciding, setDeciding] = useState<{ p: Proposal; how: 'approve' | 'reject' }>()
  return (
    <>
      <PageHead title="Prompt proposals" sub={"A model suggests better wording for a prompt and your test cases score it first. Approving saves a version labelled proposed; it never goes live by itself."}>
        <button className="sm pri" onClick={() => setAsking(true)}>Request a proposal</button>
      </PageHead>
      {asking && <Request onClose={() => setAsking(false)} onMade={(id) => { setAsking(false); setStatus('pending'); setOpen(id); list.reload(); pendingCount.reload() }} />}
      <Section flush id="list" title="Proposals" actions={<Segmented label="Show" value={status} onChange={setStatus} options={[{ value: 'pending', label: 'Waiting for you', count: pendingCount.data?.length }, { value: 'all', label: 'All' }]} />}>
        <Async state={list} what="proposals" rows={4}>{() => list.data!.length === 0 ? (
          <EmptyState title={status === 'pending' ? 'Nothing is waiting for a decision' : 'No proposals yet'} action={<button className="pri" onClick={() => setAsking(true)}>Request a proposal</button>}>Pick a workflow with test cases and the prompt to improve. The model suggests a rewrite and the score difference is worked out before you see it. Workflows with no test cases cannot get a proposal: save a few finished runs as test cases first.</EmptyState>
        ) : (
          <ul className="op-cards" style={{ margin: 0, padding: 0, listStyle: 'none' }}>
            {list.data!.map((p) => {
              const better = (p.scoreDiff ?? 0) > 0.0001
              const worse = (p.scoreDiff ?? 0) < -0.0001
              return (
                <li key={p.id}><div className="op-rowcard">
                  <span className="top"><span className="row"><Tag tone={p.status === 'pending' ? 'w' : p.status === 'approved' ? 'g' : undefined}>{p.status === 'pending' ? 'Waiting for you' : p.status === 'approved' ? 'Approved' : 'Rejected'}</Tag><b>{p.workflow}</b><span className="small muted">prompt {p.promptKey}</span></span><span className="small muted" title={exact(p.createdAt)}>{ago(p.createdAt)}</span></span>
                  <span className="op-wrap">{p.rationale ?? 'The model gave no reason.'}</span>
                  {p.baselineScore !== null && p.candidateScore !== null && (
                    <span className="px-ba" role="group" aria-label="Score before and after">
                      <span className="px-side"><span className="small muted">Now</span><b className="op-num">{pct(p.baselineScore)}</b><Meter value={p.baselineScore} label={`Current prompt scores ${pct(p.baselineScore)}`} tone="w" /></span>
                      <span className="px-side"><span className="small muted">Proposed</span><b className="op-num">{pct(p.candidateScore)}</b><Meter value={p.candidateScore} label={`Proposed prompt scores ${pct(p.candidateScore)}`} tone={better ? 'g' : worse ? 'b' : 'w'} /></span>
                      <span className="px-diff"><Tag tone={better ? 'g' : worse ? 'b' : 'n'}>{better ? `Better by ${Math.round((p.scoreDiff ?? 0) * 100)} points` : worse ? `Worse by ${Math.round(Math.abs(p.scoreDiff ?? 0) * 100)} points` : 'No difference'}</Tag><span className="small muted">on {plural(p.cases, 'test case')}</span></span>
                    </span>
                  )}
                  {p.status === 'approved' && <span className="small muted">Saved as version {p.createdVersion} under the label proposed by {p.decidedBy ?? 'someone'} {ago(p.decidedAt)}. To use it, deploy a draft with that version and promote it.</span>}
                  <span className="row">
                    <button className="sm" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? undefined : p.id)}>{open === p.id ? 'Hide the comparison' : 'Compare the wording and cases'}</button>
                    {p.status === 'pending' && <><button className="sm pri" disabled={!!busy} onClick={() => setDeciding({ p, how: 'approve' })}>Approve</button><button className="sm" disabled={!!busy} onClick={() => setDeciding({ p, how: 'reject' })}>Reject</button></>}
                  </span>
                  {open === p.id && (
                    <div className="col">
                      <div className="col" style={{ gap: 'var(--s1)' }}><b>What changed in the wording</b><TextDiff a={p.baseText} b={p.candidateText} /></div>
                      <div className="col" style={{ gap: 'var(--s1)' }}><b>Case by case</b>
                        <ScrollTable label="Score per test case"><table className="op-table"><thead><tr><th>Test case</th><th className="r">Now</th><th className="r">Proposed</th><th>Change</th></tr></thead><tbody>
                          {p.details.map((d) => <tr key={d.caseId}><td className="op-wrap">{d.name}</td><td className="r op-num">{pct(d.baseline)}</td><td className="r op-num">{pct(d.candidate)}</td><td><Tag tone={d.diff > 0 ? 'g' : d.diff < 0 ? 'b' : 'n'}>{d.diff > 0 ? 'Better' : d.diff < 0 ? 'Worse' : 'Same'}</Tag></td></tr>)}
                        </tbody></table></ScrollTable>
                      </div>
                    </div>
                  )}
                </div></li>
              )
            })}
          </ul>
        )}</Async>
      </Section>
      {deciding && (
        <Confirm title={deciding.how === 'approve' ? 'Approve this proposal?' : 'Reject this proposal?'} confirm={deciding.how === 'approve' ? 'Approve it' : 'Reject it'} danger={deciding.how === 'reject'} busy={busy === deciding.p.id} onCancel={() => setDeciding(undefined)}
          onConfirm={async () => { if (await act(deciding.p.id, () => POST(`/v1/prompt-proposals/${deciding.p.id}/${deciding.how}`, {}), deciding.how === 'approve' ? 'Saved as a new prompt version labelled proposed.' : 'Rejected.')) setDeciding(undefined) }}>
          {deciding.how === 'approve' ? (
            <>
              <p>The new wording is saved as a new version of <b>{deciding.p.promptKey}</b> under the label <b>proposed</b>.{deciding.p.scoreDiff !== null && <> On your {plural(deciding.p.cases, 'test case')} it scored {pct(deciding.p.candidateScore)} against {pct(deciding.p.baselineScore)} now.</>}</p>
              <p className="small muted">Nothing goes live. Draft, staging and live stay where they are. A proposal can only be decided once.</p>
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
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const n = cases.data?.length ?? 0
  const real = !!model && !model.startsWith('fake')
  const lack = !workflow ? 'Pick a workflow.' : cases.data && n === 0 ? 'This workflow has no test cases. Save a few finished runs as test cases first.' : !key ? 'Pick the prompt to improve.' : !model ? 'Pick the model that writes the suggestion.' : ''
  const send = async () => {
    setBusy(true)
    try { const r = await POST(`/v1/workflows/${workflow}/prompt-proposals`, { key, model }); toast(r.scoreDiff !== null && r.scoreDiff > 0 ? 'A proposal is ready and scores better.' : 'A proposal is ready. Check the score before approving.'); onMade(r.id) } catch (e) { toast((e as Error).message, true); setConfirming(false) } finally { setBusy(false) }
  }
  return (
    <Section id="request" title="Request a proposal" hint="The model suggests a rewrite, then your test cases are replayed twice (now and proposed) to score it." actions={<button className="sm" onClick={onClose}>Close</button>}>
      <div className="form-grid">
        <label className="field">Workflow<WorkflowSelect value={workflow} onChange={setWorkflow} /></label>
        <label className="field">Prompt to improve<select value={key} onChange={(e) => setKey(e.target.value)}><option value="">Pick a prompt</option>{(prompts.data ?? []).map((p) => <option key={p.key}>{p.key}</option>)}</select></label>
        <label className="field">Model that writes the suggestion<select value={model} onChange={(e) => setModel(e.target.value)}><option value="">Pick a model</option>{(models.data ?? []).map((m) => <option key={m.name} value={m.name}>{m.name}{m.name.startsWith('fake') ? ' (stand-in, free)' : ''}</option>)}</select></label>
      </div>
      {workflow && cases.data && <p className="op-note">{n === 0 ? 'This workflow has no test cases yet.' : `${plural(n, 'test case')} will be replayed on the live deployment with the current prompt, then again with the proposed wording.`}</p>}
      {real && <div className="notice warn">{model} is a real model. It is called to write the suggestion and, if your boxes use it, during the replays. You pay what it costs.</div>}
      <div className="row"><button className="pri" disabled={!!lack || busy} onClick={() => setConfirming(true)}>{busy ? <Spinner /> : 'Request the proposal'}</button>{lack && <span className="small muted">{lack}</span>}</div>
      {confirming && (
        <Confirm title="Ask for a proposal?" confirm="Ask for it" busy={busy} onConfirm={send} onCancel={() => setConfirming(false)}>
          <ul className="small" style={{ margin: 0, paddingLeft: 'var(--s4)' }}>
            <li>{model} reads the failures of <b>{workflow}</b> and rewrites <b>{key}</b>.</li>
            <li>{plural(n, 'test case')} are replayed twice. Outside systems answer from the record, so nothing is written anywhere.</li>
            <li>{real ? `${model} is a real model: this costs real money.` : 'A stand-in model costs nothing.'}</li>
            <li>Nothing changes until you approve the result, and approving never moves a label.</li>
          </ul>
        </Confirm>
      )}
    </Section>
  )
}

void usd
