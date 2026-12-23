import { useEffect, useRef, useState } from 'react'
import { ApiError, GET, POST, useGet } from './api'
import { Button, Card, Chip, EmptyState, Field, LinkButton, Loading, Notice, Select, Spinner, toast } from './ui'
import { RepeatScore } from './RepeatScore'
import { PracticeNotice } from './PracticeNotice'

/** How long a test run is followed before the panel says it is taking too long and offers Try again. */
export const TEST_TIMEOUT_MS = 60000

interface Sample { id: string; label: string; expected: string; expectedStatus?: string; madeUp: boolean }
interface SamplesInfo { source: 'folder' | 'blueprint' | 'deployed'; folder?: string; blueprint: string | null; labels: string[]; samples: Sample[]; canAddSamples: boolean }
interface Outcome {
  runId: string
  comparison?: { runId: string; match: boolean }
  kind: 'running' | 'finished' | 'waiting' | 'failed' | 'refused' | 'cancelled'
  headline: string
  detail: string
  path: { id: string; label: string; state: 'ok' | 'failed' | 'waiting' | 'running'; exit?: string }[]
  outputs: { box: string; rows: { name: string; value: string }[] } | null
  costUsd: number
  durationMs: number | null
}

type Phase =
  | { at: 'idle' }
  | { at: 'starting' }
  | { at: 'running'; runId: string; since: number }
  | { at: 'done'; outcome: Outcome }
  | { at: 'refused'; message: string; refusal?: string }
  | { at: 'timeout'; runId: string }
  | { at: 'broken'; message: string }

const money = (n: number) => `$${n.toFixed(n < 1 ? 4 : 2)}`
const seconds = (ms: number | null) => (ms === null ? 'not known' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)
const tone = (k: Outcome['kind']) => (k === 'finished' ? 'success' : k === 'waiting' ? 'accent' : k === 'cancelled' ? undefined : 'danger') as 'success' | 'accent' | 'danger' | undefined
const kindWord = (k: Outcome['kind']) => ({ finished: 'Finished', waiting: 'Waiting for a person', failed: 'Failed', refused: 'Refused', cancelled: 'Cancelled', running: 'Running' })[k]

/**
 * "Run a test": pick a sample, press the button, see what happened in plain words. It deploys a draft when there is none,
 * then compares a finished run with a previous record without calling the model again.
 */
export function RunTest({ workflow, label: fixed, title = 'Run a test', onRan, choose, refresh }: { workflow: string; /** Which deployment to run. Without it the draft is used (and made when missing). */ label?: string; title?: string; onRan?: () => void; /** Let the person pick the deployment when there is more than the draft. */ choose?: boolean; /** Changes when the page deploys, so the card reads the deployments again. */ refresh?: number }) {
  const info = useGet<SamplesInfo>(`/api/workflows/${encodeURIComponent(workflow)}/samples`)
  const [pick, setPick] = useState('')
  const [runOn, setRunOn] = useState('draft')
  const label = fixed ?? (choose ? runOn : undefined)
  const [phase, setPhase] = useState<Phase>({ at: 'idle' })
  const [deployedNow, setDeployedNow] = useState(false)
  const [sample, setSample] = useState<Sample>()
  const [adding, setAdding] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => { if (refresh) info.reload() }, [refresh])
  useEffect(() => () => clearTimeout(timer.current), [])
  useEffect(() => { clearTimeout(timer.current); setPhase({ at: 'idle' }) }, [workflow, label, pick])
  // arriving from the Home checklist (?test=1): bring the card into view
  useEffect(() => {
    if (info.data && /[?&]test=1/.test(location.hash)) document.getElementById('run-test')?.scrollIntoView({ block: 'center' })
  }, [!!info.data])

  const follow = (runId: string, since: number) => {
    const tick = async () => {
      if (Date.now() - since > TEST_TIMEOUT_MS) return setPhase({ at: 'timeout', runId })
      try {
        const o = await GET<Outcome>(`/api/runs/${runId}/outcome?compare=previous`)
        if (o.kind === 'running') {
          setPhase({ at: 'running', runId, since })
          timer.current = setTimeout(tick, 700)
        } else {
          setPhase({ at: 'done', outcome: o })
          onRan?.()
        }
      } catch (e) {
        setPhase({ at: 'broken', message: `The test started, but its result could not be read: ${(e as Error).message}` })
      }
    }
    void tick()
  }

  const run = async () => {
    const s = info.data?.samples.find((x) => x.id === (pick || info.data?.samples[0]?.id))
    clearTimeout(timer.current)
    setPhase({ at: 'starting' })
    setSample(s)
    try {
      const r = await POST<{ runId: string; deployedNow: boolean }>(`/api/workflows/${encodeURIComponent(workflow)}/test-run`, { ...(s ? { sample: s.id } : {}), ...(label ? { label } : {}) })
      setDeployedNow(r.deployedNow)
      info.reload()
      setPhase({ at: 'running', runId: r.runId, since: Date.now() })
      follow(r.runId, Date.now())
    } catch (e) {
      if (e instanceof ApiError && e.status < 500) setPhase({ at: 'refused', message: e.message, refusal: e.body?.refusal })
      else setPhase({ at: 'broken', message: (e as Error).message })
    }
  }

  const addSamples = async () => {
    if (!info.data?.folder) return
    setAdding(true)
    try {
      const r = await POST<{ note: string }>(`/api/clients/${info.data.folder}/add-samples`)
      toast(r.note)
      info.reload()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setAdding(false)
    }
  }

  const busy = phase.at === 'starting' || phase.at === 'running'
  const where = label ? `the ${label} deployment` : 'the draft deployment'
  return (
    <Card title={title} description={`Runs ${where} once with a sample input. Real models can incur charges on each run. Comparing saved results uses no additional model calls.`} id="run-test">
      {info.error ? <Notice tone="bad" action={<Button size="sm" onClick={info.reload}>Try again</Button>}>The samples could not be loaded: {info.error}</Notice>
        : !info.data ? <Loading what="the samples" />
        : info.data.samples.length === 0 ? (
          <EmptyState icon="flask" title="There is no sample to run yet"
            action={info.data.canAddSamples ? <Button variant="primary" icon="plus" loading={adding} onClick={addSamples}>Add the blueprint's sample cases</Button> : info.data.folder ? <LinkButton href={`#/clients/${info.data.folder}`}>Open the client folder</LinkButton> : <LinkButton href="#/ask">Start an interview</LinkButton>}>
            {info.data.canAddSamples
              ? `This folder started from the ${info.data.blueprint} blueprint, which comes with sample inputs. Add them and a test can run.`
              : info.data.source === 'deployed'
                ? 'This workflow was not made from a client folder or a blueprint, so Code Hands AI has no sample for it. Add a test case with a real input to its tests/cases.yaml.'
                : 'Add a test case with a real input to tests/cases.yaml, or give one real example in an interview, and it shows up here.'}
          </EmptyState>
        ) : (
          <div className="col">
            <div className="row">
              <div style={{ minWidth: 220, flex: '0 1 420px' }}>
                <Field label="Sample"><Select value={pick || info.data.samples[0].id} disabled={busy} onChange={(e) => setPick(e.target.value)}>{info.data.samples.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</Select></Field>
              </div>
              {choose && !fixed && info.data.labels.some((l) => l !== 'draft') && (
                <div style={{ minWidth: 160 }}><Field label="Run on"><Select value={runOn} disabled={busy} onChange={(e) => setRunOn(e.target.value)}>{['draft', ...info.data.labels.filter((l) => l !== 'draft')].map((l) => <option key={l} value={l}>{l}{l === 'draft' && !info.data!.labels.includes('draft') ? ' (made for you)' : ''}</option>)}</Select></Field></div>
              )}
              <Button variant="primary" icon="play" loading={phase.at === 'starting' || phase.at === 'running'} disabled={busy} onClick={run} style={{ alignSelf: 'flex-end' }} data-testid="run-a-test">Run a test</Button>
            </div>
            {(() => {
              const s = info.data.samples.find((x) => x.id === (pick || info.data!.samples[0].id))
              return s?.madeUp ? <p className="small muted">This sample is made up from the fields the process receives. It is not a real example, so read the result with that in mind.</p> : s?.expected ? <p className="small muted">{s.expected}</p> : null
            })()}
            {!info.data.labels.includes(label ?? 'draft') && (label ?? 'draft') === 'draft' && <p className="small muted">There is no draft yet. Running a test deploys one first.</p>}
            {phase.at === 'done' && <PracticeNotice workflow={workflow} label={label ?? 'draft'} env={!label || label === 'draft' || label === 'staging' ? 'staging' : 'live'} />}
            <Result phase={phase} deployedNow={deployedNow} sample={sample} again={run} />
          </div>
        )}
    </Card>
  )
}

function Result({ phase, deployedNow, sample, again }: { phase: Phase; deployedNow: boolean; sample?: Sample; again: () => void }) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (phase.at !== 'running') return
    const t = setInterval(() => setNow(Date.now()), 500)
    return () => clearInterval(t)
  }, [phase.at])
  if (phase.at === 'idle') return null
  const deployNote = deployedNow ? <Notice tone="good">There was no draft, so Code Hands AI deployed one from the client files first.</Notice> : null
  if (phase.at === 'starting') return <div className="row muted" aria-live="polite"><Spinner /> Starting the test (deploying a draft first if there is none).</div>
  if (phase.at === 'running') return <div className="col" aria-live="polite">{deployNote}<div className="row muted"><Spinner /> Running the sample... {Math.max(0, Math.round((now - phase.since) / 1000))} s</div></div>
  if (phase.at === 'refused') return <Notice tone="warn" action={<Button size="sm" onClick={again}>Try again</Button>}><b>The test did not start.</b> {phase.message}</Notice>
  if (phase.at === 'broken') return <Notice tone="bad" action={<Button size="sm" onClick={again}>Try again</Button>}><b>Something went wrong.</b> {phase.message}</Notice>
  if (phase.at === 'timeout') return <Notice tone="warn" action={<><LinkButton size="sm" href={`#/runs/${phase.runId}`}>Open the run</LinkButton><Button size="sm" onClick={again}>Try again</Button></>}><b>This is taking longer than a minute.</b> The run may still finish. Open it to see where it is, or run the test again.</Notice>
  const o = phase.outcome
  const same = sample?.expectedStatus && ['finished', 'waiting', 'failed'].includes(o.kind) ? sample.expectedStatus === o.kind : undefined
  return (
    <div className="col result-panel" aria-live="polite" data-outcome={o.kind}>
      {deployNote}
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h3 style={{ margin: 0 }}><Chip status={tone(o.kind)}>{kindWord(o.kind)}</Chip> <span>{o.headline}</span></h3>
        <span className="small muted">{seconds(o.durationMs)} · cost {money(o.costUsd)}</span>
      </div>
      <p>{o.detail}</p>
      {o.kind === 'finished' && (
        <div data-testid="test-comparison">
          {o.comparison ? <Notice tone={o.comparison.match ? 'good' : 'warn'}>
            {o.comparison.match ? 'The path and outputs matched the previous test.' : 'The path or outputs changed since the previous test.'}{' '}
            <a href={`#/runs/${o.comparison.runId}`}>Open previous test</a>
          </Notice> : <p className="small muted">No previous completed test with the same input and deployment to compare yet.</p>}
        </div>
      )}
      {['finished', 'waiting', 'failed'].includes(o.kind) && <RepeatScore key={o.runId} runId={o.runId} />}
      {same !== undefined && <p className="small muted">{same ? 'That is what the sample said would happen.' : 'That is different from what the sample said would happen.'}</p>}
      {o.path.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <span className="small muted">The path through the boxes</span>
          <ol className="row" style={{ listStyle: 'none', padding: 0, margin: 0, gap: 6 }} aria-label="Path through the boxes">
            {o.path.map((p, i) => <li key={`${p.id}-${i}`}><Chip status={p.state === 'failed' ? 'danger' : p.state === 'waiting' ? 'accent' : undefined}>{p.label}{p.exit ? ` (${p.exit})` : ''}</Chip></li>)}
          </ol>
        </div>
      )}
      {o.outputs && o.outputs.rows.length > 0 && (
        <div className="col" style={{ gap: 4 }}>
          <span className="small muted">What "{o.outputs.box}" handed on</span>
          <div className="scroll-x" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
            <table><tbody>{o.outputs.rows.map((r) => <tr key={r.name}><td><code>{r.name}</code></td><td>{r.value}</td></tr>)}</tbody></table>
          </div>
        </div>
      )}
      <div className="row">
        <LinkButton href={`#/runs/${o.runId}`} variant={o.kind === 'finished' ? 'primary' : undefined}>Open the run</LinkButton>
        {o.kind === 'waiting' && <LinkButton variant="primary" href="#/review">Open the Review queue</LinkButton>}
        {(o.kind === 'failed' || o.kind === 'refused') && <Button onClick={again}>Try again</Button>}
        {(o.kind === 'finished' || o.kind === 'waiting') && <><Button onClick={again}>Run it again</Button><span className="small muted">One more run may incur model charges.</span></>}
      </div>
    </div>
  )
}
