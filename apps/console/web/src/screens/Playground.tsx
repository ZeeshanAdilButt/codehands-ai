import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, GET, POST, getTenant, useGet } from '../api'
import type { Touch } from '../data-view'
import { Touches } from '../Touches'
import { Readable } from '../Readable'
import { answerName, modelLabel, onPlan } from '../RunWith'
import { labelOf } from '../readable-value'
import { InputForm, type Input } from '../InputForm'
import { Button, EmptyState, KIND_LABEL, KindIcon, Notice, Skeleton, Spinner, confirmDialog, toast } from '../ui'
import { DraftBehind } from '../DraftBehind'
import { liveWords, type WaitingAssistant } from '../assistants'
import { ConfirmRefusal, SetupReport, refusedFor, type Refused } from '../SetupReport'
import { testWaitingWords, type DocumentsChat } from '../setup-report'

/** What an answer of the Playground may say about the setup of the folder and about assistants that wait. */
type SaidSetup = { documentsAndChat?: DocumentsChat; assistantsWaiting?: WaitingAssistant[] }
import type { Behind } from '../draft-behind'
import { readChanges, writeChanges } from '../session-draft'
import { startIsLate } from '../start-ready'
import { ChangeList, ErrorState, StatusPill, TextDiff, ago, diffJson, dur, plural, short, usd, useQuery, verOf } from '../operate-ui'
import { ModelPolicyEditor, modelsUsedInSpec, type ModelSpecUI } from './ModelPolicyEditor'

/** Where a workflow is tried and changed, set to a run, a sample, a step or a version. */
export const playgroundLink = (workflow: string, at: { run?: string; step?: string; version?: string; sample?: string } = {}) =>
  `#/workflow/${encodeURIComponent(workflow)}?${new URLSearchParams(Object.entries({ tab: 'try', ...at }).filter((e): e is [string, string] => !!e[1]))}`

interface Step { id: string; label: string; model: ModelSpecUI | null; prompts: { key: string; version: number; text: string }[] }
interface Setup {
  workflow: string; version: string | null; runWith: string | null; steps: Step[]; models: string[]; fromFolder: boolean; behind: Behind | null
  /** Connections the steps name that are not set up for a test. */
  missing: string[]
  /** Every step, in order. */
  flow: { id: string; label: string; kind: string }[]
  /** Prompt to the other workflows that use it too. */
  shared: Record<string, string[]>
  /** The fields the trigger takes, when there is no sample to start from. */
  blank: { input: Input; needed: string[] }
  samples: { id: string; label: string; expected: string }[]
  sample: { id: string; input: Input } | null
  run: { id: string; status: string; input: Input; purged: boolean; prompts: Record<string, string>; models: Record<string, ModelSpecUI> } | null
}
interface Try { id: string; status: string; parentRunId: string | null; version: string; costUsd: number; ms: number; createdAt: string; prompts: string[]; models: Record<string, string>; input: boolean; sample: string | null; record: boolean }
interface NodeRow { nodeId: string; visit: number; status: string; output: unknown; error: string | null; port: string | null; ms: number | null; model: string | null; costUsd: number }
interface RunData { run: { id: string; workflow: string; bundleId: string | null; status: string; costUsd: number; error: string | null; parentRunId: string | null }; nodes: NodeRow[]; reviews: { id: string; status: string; question: string }[] }
interface Deployed { labels: Record<string, { bundleId: string }>; bundles: { id: string; labels: string[]; createdAt: string; testScore: number | null }[] }

const going = (s: string) => s === 'queued' || s === 'running'
const specWords = (m: ModelSpecUI | null | undefined) => (!m ? 'the default model' : typeof m === 'string' ? modelLabel(m) : `${m.strategy} (${modelsUsedInSpec(m).map(modelLabel).join(', ')})`)
const savedWords = (m: ModelSpecUI | null | undefined, runWith: string | null) => (runWith && typeof m === 'string' && m.startsWith('fake') ? modelLabel(runWith) : specWords(m))
/** A field left empty in a form that started empty was not given, unless the workflow cannot start without it. */
const filled = (i: Input, needed: string[]): Input => Object.fromEntries(Object.entries(i).filter(([k, v]) => v !== '' || needed.includes(k)))
const without = <T,>(o: Record<string, T>, key: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key))

/** Reads a run until it is over or waits. */
function useRun(id: string | undefined) {
  const [data, setData] = useState<RunData>()
  const [error, setError] = useState<string>()
  useEffect(() => {
    setData(undefined)
    setError(undefined)
    if (!id) return
    let alive = true
    let failed = 0
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const r = await GET<RunData>(`/v1/runs/${id}`)
        if (!alive) return
        failed = 0
        setData(r)
        if (going(r.run.status)) timer = setTimeout(read, 900)
      } catch (e) {
        if (!alive) return
        if (++failed > 4) setError((e as Error).message)
        else timer = setTimeout(read, 2000)
      }
    }
    void read()
    return () => { alive = false; clearTimeout(timer) }
  }, [id])
  return { data, error }
}

/** Old links to the Playground, which had a screen of its own, open the workflow they are about. */
export function PlaygroundMoved() {
  const Q = useQuery()
  useEffect(() => {
    const workflow = Q.get('workflow')
    const { run, step, version, sample } = Object.fromEntries(Q.q)
    location.replace(workflow ? playgroundLink(workflow, { run, step, version, sample }) : '#/workflows')
  }, [])
  return <Skeleton h={320} />
}

/**
 * Try a workflow with another input, prompt or model, see what became different, and keep what is better: the first tab of
 * every workflow, from its first run to going live. A try is a test run; it leaves no version behind until it is saved.
 */
export function Bench({ workflow, owner, onSteps, onVersions }: { workflow: string; owner: boolean; /** Opens the picture, where steps are added and moved. */ onSteps?: () => void; /** A version was made, or another one went live. */ onVersions?: () => void }) {
  const Q = useQuery()
  const at = `/api/workflows/${encodeURIComponent(workflow)}/playground`
  const from = Q.get('run')
  const asked = Q.get('sample')
  const version = Q.get('version')
  const setup = useGet<Setup>(`${at}?${new URLSearchParams({ ...(from ? { run: from } : asked ? { sample: asked } : {}), ...(version ? { version } : {}) })}`)
  const tries = useGet<Try[]>(`${at}/tries`)
  const recent = useGet<{ items: { id: string; status: string; mode: string; createdAt: string; about?: string | null }[] }>(`/v1/run-list?workflow=${encodeURIComponent(workflow)}&limit=15`)
  const dep = useGet<Deployed>(`/v1/workflows/${encodeURIComponent(workflow)}/deployments`)

  const draftKey = `try:${getTenant()}:${workflow}`
  const [left] = useState(() => readChanges<ModelSpecUI>(draftKey))
  const [texts, setTexts] = useState(left.texts)
  const [models, setModels] = useState(left.models)
  useEffect(() => writeChanges(draftKey, texts, models), [draftKey, texts, models])
  // what was left unsaved wins over what the run in the address had tried, the first time it is read
  const restored = useRef(Object.keys(left.texts).length + Object.keys(left.models).length > 0)
  const [input, setInput] = useState<Input>()
  const [badInput, setBadInput] = useState<string[]>([])
  const [record, setRecord] = useState(false)
  const [busy, setBusy] = useState<'run' | 'keep' | 'live'>()
  const [shown, setShown] = useState<string>()
  const [against, setAgainst] = useState<string>()
  const ranFrom = useRef<string | undefined>(undefined)
  const [kept, setKept] = useState<{ bundleId: string; words: string; models: boolean; fromFolder: boolean }>()
  const d = setup.data
  const late = startIsLate({ run: from, sample: asked, version }, d, { loading: setup.loading, failed: !!setup.error })
  const result = useRun(shown)
  const other = useRun(against)

  // another start: its own input, and what that run had tried. The changes made here stay when only the sample changes.
  const start = d ? d.run?.id ?? d.sample?.id ?? '' : undefined
  useEffect(() => {
    if (!d) return
    setInput(undefined)
    setBadInput([])
    setRecord(false)
    const mine = restored.current
    restored.current = false
    if (!d.run) return
    if (Object.keys(d.run.prompts).length) setTexts((t) => (mine ? { ...d.run!.prompts, ...t } : { ...t, ...d.run!.prompts }))
    if (Object.keys(d.run.models).length) setModels((m) => (mine ? { ...d.run!.models, ...m } : { ...m, ...d.run!.models }))
    if (!shown) setShown(d.run.id)
  }, [start])
  // the list of tries shows how the one on the screen ended
  const ended = result.data && !going(result.data.run.status) ? result.data.run.id : undefined
  useEffect(() => { if (ended) tries.reload() }, [ended])

  // a new workflow has no version yet; its first draft is made when it is opened, so its prompts are here before anything ran
  const [noDraft, setNoDraft] = useState<string>()
  const leftRef = useRef<HTMLElement>(null)
  const asking = useRef(false)
  // what making the first draft set up besides the workflow, the assistants a try leaves waiting, and a refusal that a button can mend
  const [said, setSaid] = useState<SaidSetup>({})
  const [refused, setRefused] = useState<Refused>()
  const saySetup = (r: SaidSetup) => {
    setRefused(undefined)
    setSaid((was) => ({ documentsAndChat: r.documentsAndChat ?? was.documentsAndChat, assistantsWaiting: r.assistantsWaiting }))
  }
  const firstDraft = async () => {
    if (asking.current) return
    asking.current = true
    setNoDraft(undefined)
    try {
      saySetup(await POST<SaidSetup>(`${at}/draft`))
      setup.reload()
      dep.reload()
    } catch (e) {
      setRefused(refusedFor(e))
      setNoDraft((e as Error).message)
    } finally {
      asking.current = false
    }
  }
  const needsDraft = !!d && !d.version && d.fromFolder
  useEffect(() => { if (needsDraft) void firstDraft() }, [needsDraft])

  const steps = d?.steps ?? []
  const step = steps.find((s) => s.id === Q.get('step')) ?? steps.find((s) => s.prompts.length) ?? steps[0]
  const original = Object.fromEntries(steps.flatMap((s) => s.prompts.map((p) => [p.key, p])))
  const changedTexts = Object.fromEntries(Object.entries(texts).filter(([k, t]) => original[k] && original[k].text !== t))
  const changedModels = Object.fromEntries(Object.entries(models).filter(([id, m]) => { const s = steps.find((x) => x.id === id); return s && JSON.stringify(s.model) !== JSON.stringify(m) }))
  const changes = Object.keys(changedTexts).length + Object.keys(changedModels).length
  const first = d?.run?.input ?? d?.sample?.input ?? d?.blank.input ?? {}
  const inputChanged = !!input && JSON.stringify(input) !== JSON.stringify(first)
  const empty = Object.entries(changedTexts).find(([, t]) => !t.trim())?.[0]
  const blocked = badInput.length ? `The input field ${badInput.join(', ')} is not valid JSON.` : empty ? `The prompt ${empty} is empty.` : d?.run?.purged ? 'The data of this run was deleted. Pick a sample or another run.' : undefined

  // who will answer, so that a cost is never a surprise
  const used = [...new Set(steps.flatMap((s) => modelsUsedInSpec(changedModels[s.id] ?? s.model ?? undefined)).map((m) => (m.startsWith('fake') && d?.runWith) || m))]
  const paid = used.filter((m) => !m.startsWith('fake') && !onPlan(m))
  const plan = used.filter(onPlan).map(answerName)
  const cost = paid.length ? `Calls ${paid.join(', ')}. You pay what it costs.` : plan.length > 1 ? `${plan.join(' and ')} answer, on your plans.` : plan.length ? `${plan[0]} answers, on your plan.` : 'Practice answers. This costs nothing; the prices shown are examples.'

  const run = async (allowStaging = false): Promise<void> => {
    setBusy('run')
    try {
      const r = await POST<{ runId: string; bundleId: string } & SaidSetup>(`${at}/run`, {
        ...(d?.run ? { run: d.run.id } : d?.sample ? { sample: d.sample.id } : {}), ...(d?.version ? { bundleId: d.version } : {}),
        ...(d?.run || d?.sample ? (input ? { input } : {}) : { input: filled(input ?? first, d?.blank.needed ?? []) }), prompts: changedTexts, models: changedModels, ...(record && !inputChanged ? { record } : {}), ...(allowStaging ? { allowStaging } : {}),
      })
      // beside the run it was made from the first time, then beside the one that was on the screen. Another sample is another
      // email, so its first answer stands alone.
      setAgainst(ranFrom.current === start ? shown : d?.run?.id)
      ranFrom.current = start
      setShown(r.runId)
      // only an answer that says something: a run that deployed nothing leaves what the first draft said on screen
      if (r.documentsAndChat || r.assistantsWaiting) saySetup(r)
      if (!d?.version) { setup.reload(); dep.reload() }
      tries.reload()
      recent.reload()
    } catch (e) {
      const real: string[] | undefined = e instanceof ApiError && e.body?.refusal === 'real-system' ? e.body.systems : undefined
      if (!real) return refusedFor(e) ? setRefused(refusedFor(e)) : toast((e as Error).message, true)
      if (await confirmDialog({ title: 'Run on your test systems?', body: `This run calls the test connections of ${real.join(', ')} and can write there. Live connections are not used.${d?.run ? ' To call nothing at all, cancel and tick "Answer outside systems from this run".' : ''}`, confirmLabel: 'Run it once', tone: 'danger' })) return run(true)
    } finally {
      setBusy(undefined)
    }
  }

  const keep = async () => {
    if (!d?.version) return
    setBusy('keep')
    try {
      const r = await POST<{ bundleId: string; prompts: { key: string; version: number }[]; models: string[]; fromFolder: boolean }>(`${at}/keep`, { bundleId: d.version, prompts: changedTexts, models: changedModels })
      const words = [...r.prompts.map((p) => `${p.key} version ${p.version}`), ...r.models.map((id) => `the model of ${steps.find((s) => s.id === id)?.label ?? id}`)].join(', ')
      setKept({ bundleId: r.bundleId, words, models: r.models.length > 0, fromFolder: r.fromFolder })
      setTexts({})
      setModels({})
      dep.reload()
      Q.set({ version: r.bundleId })
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(undefined)
    }
  }

  const bundles = dep.data?.bundles ?? []
  const liveId = dep.data?.labels.live?.bundleId
  const draftId = dep.data?.labels.draft?.bundleId
  const known = useRef<string>(undefined)
  useEffect(() => {
    if (!dep.data) return
    const now = `${draftId} ${liveId}`
    if (known.current !== undefined && known.current !== now) onVersions?.()
    known.current = now
  }, [dep.data, draftId, liveId])
  const base = bundles.find((b) => b.id === d?.version)
  const nameOf = (id: string) => verOf(bundles, id)
  const goLive = async () => {
    if (!base) return
    const score = base.testScore
    const good = score !== null && score >= 0.999
    const yes = await confirmDialog({
      title: `Make ${nameOf(base.id).toLowerCase()} live?`, tone: good ? 'primary' : 'danger', confirmLabel: good ? 'Make it live' : 'Make it live anyway',
      body: <>
        <p>New runs of {workflow} use it from now on. Runs that have started keep their version{liveId ? <>, and you can go back to {nameOf(liveId).toLowerCase()} on <a href={`#/deployments/${workflow}`}>Deployments</a></> : null}.</p>
        <p>{score === null ? 'Its test cases have not been run yet. Run them first on the Tests screen if live work depends on it.' : `It passes ${Math.round(score * 100)}% of its test cases.`}</p>
      </>,
    })
    if (!yes) return
    setBusy('live')
    try {
      await POST(`/v1/workflows/${encodeURIComponent(workflow)}/labels`, { label: 'live', bundleId: base.id })
      toast(`${nameOf(base.id)} is live.`)
      setKept(undefined)
      dep.reload()
      // an assistant of the blueprint can only be made once its workflow is live
      await POST<{ made: string[]; waiting: WaitingAssistant[]; removed?: string[] }>(`/api/workflows/${encodeURIComponent(workflow)}/assistants`)
        .then((r) => { const said = liveWords(r); if (said) toast(said, r.waiting.length > 0 || !!r.removed?.length) })
        .catch((e) => toast(`The assistants of the blueprint could not be made: ${(e as Error).message}`, true))
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(undefined)
    }
  }

  // Ctrl+Enter anywhere on the screen
  const press = useRef<() => void>(() => {})
  press.current = () => { if (d && !busy && !blocked && !late) void run() }
  useEffect(() => {
    const f = (e: KeyboardEvent) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !document.querySelector('.modal')) { e.preventDefault(); press.current() } }
    addEventListener('keydown', f)
    return () => removeEventListener('keydown', f)
  }, [])

  const startFrom = (v: string) => Q.set(v.startsWith('r:') ? { run: v.slice(2), sample: undefined, version: undefined } : { sample: v.slice(2), run: undefined })
  const runs = (recent.data?.items ?? []).filter((r) => r.id !== from)
  return (
    <>
      <div className="pl-bar">
        <label className="field pl-from">Try it with
          <select value={from ? `r:${from}` : `s:${late ? asked : d?.sample?.id ?? asked}`} onChange={(e) => startFrom(e.target.value)}>
            {!!d?.samples.length && <optgroup label="Samples">{d.samples.map((s) => <option key={s.id} value={`s:${s.id}`}>{s.label}</option>)}</optgroup>}
            {!d?.samples.length && !from && <option value="s:">What I type below</option>}
            <optgroup label="Runs">
              {from && <option value={`r:${from}`}>Run {short(from)}</option>}
              {runs.map((r) => <option key={r.id} value={`r:${r.id}`}>{r.about ? `${r.about.slice(0, 60)}, ` : ''}{short(r.id)}, {ago(r.createdAt)}</option>)}
            </optgroup>
          </select>
        </label>
        <label className="field">Workflow version
          <select value={d?.version ?? ''} disabled={!bundles.length} onChange={(e) => { setKept(undefined); Q.set({ version: e.target.value }) }}>
            {!d?.version && <option value="">Not deployed yet</option>}
            {d?.version && !base && <option value={d.version}>{short(d.version)}</option>}
            {bundles.slice(0, 40).map((b) => <option key={b.id} value={b.id}>{nameOf(b.id)}{b.labels.length ? ` (${b.labels.join(', ')})` : ''}</option>)}
          </select>
        </label>
        <span className="grow" />
        <div className="pl-acts">
          {changes > 0 && d?.version && <Button loading={busy === 'keep'} disabled={!!busy || !!empty} title="Saves the prompts as new versions and puts them on the draft" onClick={() => void keep()}>Save as a new version</Button>}
          {changes === 0 && !!shown && result.data?.run?.status !== 'failed' && base && base.id !== liveId && <Button icon="rocket" loading={busy === 'live'} disabled={!!busy || !owner} title={owner ? undefined : 'Only the agency owner makes a version live'} onClick={() => void goLive()}>Make {nameOf(base.id).toLowerCase()} live</Button>}
          <Button variant="primary" icon="play" loading={busy === 'run' || (late && setup.loading)} disabled={!d || !!busy || !!blocked || late} title={blocked ?? (late ? 'Reading what you chose' : 'Ctrl+Enter')} onClick={() => void run()}>Run</Button>
        </div>
      </div>
      <DraftBehind workflow={workflow} behind={d?.behind} busy={!!busy} onDeployed={(id) => { setKept(undefined); dep.reload(); Q.set({ version: id }) }} />
      {!!d?.missing.length && <Notice tone="warn" action={<a href="#/connections">Open Connections</a>}><b>{d.missing.length === 1 ? `The connection ${d.missing[0]} is not set up yet.` : `These connections are not set up yet: ${d.missing.join(', ')}.`}</b> A run stops at the step that uses {d.missing.length === 1 ? 'it' : 'them'}. Save {d.missing.length === 1 ? 'it' : 'each one'} under this name for drafts and tests.</Notice>}
      {late && setup.error && <Notice tone="bad" action={<Button size="sm" onClick={setup.reload}>Try again</Button>}>What you chose could not be read, so it cannot run yet. {setup.error}</Notice>}
      {blocked && <p className="small" style={{ color: 'var(--bad)' }}>{blocked}</p>}
      {refused && <ConfirmRefusal refused={refused} onDone={() => { setRefused(undefined); if (needsDraft) void firstDraft() }} />}
      <SetupReport setup={said.documentsAndChat} waiting={said.assistantsWaiting} folder={said.documentsAndChat?.folder} words={(rest) => testWaitingWords(rest, !!d?.fromFolder)} />
      {kept && <Notice tone="good"><b>Saved on the draft: {kept.words}.</b> {owner ? 'Run it once more, then make it live.' : 'The agency owner can make it live.'}{kept.models && kept.fromFolder ? ' The model is not written into the files of this workflow, so the next deploy from the files takes the old one again.' : ''}</Notice>}

      {setup.error && !d ? <ErrorState what="this workflow" error={setup.error} retry={setup.reload} /> : !d ? <Skeleton h={320} /> : (
        <>
        {needsDraft && (noDraft ? <Notice tone="bad" action={<Button size="sm" onClick={() => void firstDraft()}>Try again</Button>}>This workflow cannot be tried yet. {noDraft}</Notice> : <p className="row muted"><Spinner /> Getting it ready to try</p>)}
        {d.flow.length > 0 && <FlowStrip flow={d.flow} steps={steps} at={step?.id} changed={(s) => !!changedModels[s.id] || s.prompts.some((p) => p.key in changedTexts)} onPick={(id) => Q.set({ step: id })} onSteps={onSteps} />}
        {!needsDraft && <div className="pl-grid">
          <section className="pl-left" ref={leftRef} aria-label="What to try">
            {step ? <>
              <div className="pl-head"><h2>{step.label}</h2>{changes > 0 && <button type="button" className="sm quiet" onClick={() => { setTexts({}); setModels({}) }}>Undo {plural(changes, 'change')}</button>}</div>
              <StepEditor key={step.id} runWith={d.runWith} step={step} all={d.models} shared={d.shared} texts={texts} model={changedModels[step.id]} onText={(k, t) => setTexts(t === undefined ? without(texts, k) : { ...texts, [k]: t })} onModel={(m) => setModels(m === undefined ? without(models, step.id) : { ...models, [step.id]: m })} />
            </> : <p className="muted">No step of this workflow uses a prompt or a model, so only the input can change.</p>}

            <div className="pl-head"><h2>Input</h2>{inputChanged && <button type="button" className="sm edit-action" onClick={() => { setInput(undefined); setBadInput([]) }}>Undo</button>}</div>
            {!d.samples.length && !from && d.fromFolder && <ReadySamples workflow={d.workflow} onAdded={setup.reload} />}
            <InputForm key={start} value={first} onChange={setInput} onBad={setBadInput} fresh={!input} />
            {d.run && !going(d.run.status) && !inputChanged && <label className="row small"><input type="checkbox" checked={record} onChange={(e) => setRecord(e.target.checked)} />Answer outside systems from this run</label>}
            <p className="small muted">{cost} {record && !inputChanged ? 'Nothing outside is called. A step that asks for something this run did not ask for stops there.' : 'Runs on the test systems of this workflow.'}</p>
          </section>

          <section className="pl-right" aria-label="Result">
            {!shown ? <EmptyState icon="play" title="Nothing has run yet" action={<Button variant="primary" icon="play" disabled={!!busy || !!blocked || late} onClick={() => void run()}>Run</Button>}>Run it once as it is. Then change something and run it again: both results stand side by side.</EmptyState>
              : result.error ? <ErrorState what="the run" error={result.error} />
              : <Result now={result.data} before={other.data} waitBefore={!!against} label={(id) => steps.find((s) => s.id === id)?.label} workflow={workflow} canChange={(id) => id !== step?.id && steps.some((s) => s.id === id)} onChange={(id) => { Q.set({ step: id }); leftRef.current?.scrollIntoView({ block: 'nearest' }) }} />}
            {!!tries.data?.length && (
              <section className="pl-tries" aria-labelledby="pl-tries">
                <h2 id="pl-tries">Earlier tries</h2>
                <ul>
                  {tries.data.map((t) => (
                    <li key={t.id} data-on={t.id === shown || undefined}>
                      <button type="button" className="pl-try" aria-current={t.id === shown || undefined} onClick={() => { if (t.id === against) setAgainst(undefined); setShown(t.id) }}>
                        <span>{changedWords(t, (id) => steps.find((s) => s.id === id)?.label ?? id)}</span>
                        <span className="small muted">{ago(t.createdAt)}, {dur(t.ms)}, {usd(t.costUsd)}{bundles.length ? `, ${nameOf(t.version)}` : ''}</span>
                      </button>
                      <StatusPill status={t.status} highlightSuccess />
                      {t.id !== shown && <button type="button" className="sm quiet" aria-pressed={t.id === against} onClick={() => setAgainst(t.id === against ? undefined : t.id)}>{t.id === against ? 'Compared' : 'Compare'}</button>}
                      <button type="button" className="sm quiet" title="Takes its input, prompts and models" onClick={() => { setTexts({}); setModels({}); setShown(t.id); setAgainst(undefined); Q.set({ run: t.id, sample: undefined, version: t.version }) }}>Go on from this</button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </section>
        </div>}
        </>
      )}
    </>
  )
}

/** The workflow as one line of steps. The ones with a prompt or a model open here; the others only show where they stand. */
function FlowStrip({ flow, steps, at, changed, onPick, onSteps }: { flow: Setup['flow']; steps: Step[]; at?: string; changed: (s: Step) => boolean; onPick: (id: string) => void; onSteps?: () => void }) {
  return (
    <div className="pl-flow">
      <ol className="pl" aria-label="Steps of the workflow">
        {flow.map((f) => {
          const s = steps.find((x) => x.id === f.id)
          const mine = s && changed(s)
          const inside = <>
            <span className="pl-icon"><KindIcon kind={f.kind} size={14} /></span>
            <span className="pl-text"><span className="pl-name">{f.label}</span><span className="pl-note">{mine ? 'Changed, not saved' : s ? (s.prompts.length ? 'Prompt and model' : 'Model') : KIND_LABEL[f.kind] ?? 'Step'}</span></span>
          </>
          return <li key={f.id} data-state={s ? undefined : 'plain'} data-changed={mine || undefined}>{s ? <button type="button" aria-pressed={f.id === at} onClick={() => onPick(f.id)}>{inside}</button> : <span className="pl-still">{inside}</span>}</li>
        })}
      </ol>
      {onSteps && <button type="button" className="sm quiet" onClick={onSteps}>Add or change steps</button>}
    </div>
  )
}

const changedWords = (t: Try, label: (id: string) => string) => {
  const parts = [...t.prompts.map((p) => `Prompt ${p}`), ...Object.entries(t.models).map(([id, m]) => `${label(id)} on ${m.split(', ').map(modelLabel).join(', ')}`), ...(t.input ? ['Input changed'] : [])]
  return `${parts.length ? parts.join(', ') : 'As saved'}${t.record ? ' (from the record)' : ''}`
}

/** A folder that came without the samples of the blueprint it was made from: offers them where a person would need one. */
function ReadySamples({ workflow, onAdded }: { workflow: string; onAdded: () => void }) {
  const info = useGet<{ folder?: string; canAddSamples: boolean }>(`/api/workflows/${encodeURIComponent(workflow)}/samples`)
  const [busy, setBusy] = useState(false)
  if (!info.data?.folder || !info.data.canAddSamples) return null
  const add = async () => {
    setBusy(true)
    try { toast((await POST<{ note: string }>(`/api/clients/${encodeURIComponent(info.data!.folder!)}/add-samples`)).note); onAdded() } catch (e) { toast((e as Error).message, true) } finally { setBusy(false) }
  }
  return <Notice action={<Button size="sm" loading={busy} disabled={busy} onClick={() => void add()}>Add the samples</Button>}>This workflow has no sample yet. The one it was made from comes with some.</Notice>
}

/** One step: the text of its prompts, with the saved versions to go back to, and its model. */
function StepEditor({ runWith, step, all, shared, texts, model, onText, onModel }: { /** What answers for the practice models, when that is set. */ runWith: string | null; step: Step; all: string[]; shared: Record<string, string[]>; texts: Record<string, string>; model?: ModelSpecUI; onText: (key: string, text: string | undefined) => void; onModel: (m: ModelSpecUI | undefined) => void }) {
  const [more, setMore] = useState(typeof model === 'object')
  return (
    <div className="col" style={{ gap: 'var(--s3)' }}>
      {step.prompts.map((p) => <PromptField key={`${p.key} ${p.version}`} p={p} shared={shared[p.key]} text={texts[p.key]} onText={(t) => onText(p.key, t === p.text ? undefined : t)} />)}
      {more ? <ModelPolicyEditor value={model} models={all} onChange={onModel} allowKeepSame keepLabel={`As saved: ${savedWords(step.model, runWith)}`} /> : (
        <label className="field">Model
          <select value={typeof model === 'string' ? model : ''} onChange={(e) => (e.target.value === '+' ? setMore(true) : onModel(e.target.value || undefined))}>
            <option value="">As saved: {savedWords(step.model, runWith)}</option>
            {all.filter((m) => m !== step.model).map((m) => <option key={m} value={m}>{modelLabel(m)}</option>)}
            <option value="+">Several models with rules</option>
          </select>
        </label>
      )}
    </div>
  )
}

function PromptField({ p, shared, text, onText }: { p: Step['prompts'][number]; shared?: string[]; text?: string; onText: (t: string) => void }) {
  const saved = useGet<{ versions: { id: string; version: number; text: string; labels: string[] }[] }>(`/v1/prompts/${encodeURIComponent(p.key)}`)
  const now = text ?? p.text
  const versions = saved.data?.versions ?? []
  const same = now === p.text ? p.version : versions.find((v) => v.text === now)?.version
  const [diff, setDiff] = useState(false)
  return (
    <div className="col" style={{ gap: 'var(--s1)' }}>
      <div className="pl-prompt">
        <label htmlFor={`pl-${p.key}`} title={p.key}>Prompt</label>
        <select aria-label={`Version of ${p.key}`} value={same ?? ''} onChange={(e) => { const v = versions.find((x) => x.version === Number(e.target.value)); if (v) onText(v.text) }}>
          {same === undefined && <option value="">Not saved</option>}
          {!versions.length && <option value={p.version}>Prompt version {p.version}</option>}
          {versions.map((v) => <option key={v.id} value={v.version}>Prompt version {v.version}{v.labels.length ? ` (${v.labels.join(', ')})` : ''}</option>)}
        </select>
      </div>
      <textarea id={`pl-${p.key}`} className="mono" rows={Math.min(18, Math.max(7, now.split('\n').length + 1))} value={now} onChange={(e) => onText(e.target.value)} />
      {!!shared?.length && <span className="small muted">Also used by {shared.join(', ')}. A saved change reaches {shared.length === 1 ? 'it' : 'them'} at the next deploy.</span>}
      {now !== p.text && <div className="row prompt-actions"><button type="button" className="sm edit-action" aria-expanded={diff} onClick={() => setDiff(!diff)}>{diff ? 'Hide the difference' : `Show the difference with version ${p.version}`}</button><button type="button" className="sm edit-action" onClick={() => onText(p.text)}>Undo</button></div>}
      {diff && now !== p.text && <TextDiff a={p.text} b={now} />}
    </div>
  )
}

/** What a run gave, step by step, beside another run when there is one. The steps that gave another answer are open. */
function Result({ now, before, waitBefore, label, workflow, canChange, onChange }: { canChange: (id: string) => boolean; onChange: (id: string) => void; now?: RunData; before?: RunData; waitBefore: boolean; label: (id: string) => string | undefined; workflow: string }) {
  const g = useGet<{ ir: { nodes: Record<string, { label?: string }> } }>(now?.run.bundleId ? `/v1/workflows/${encodeURIComponent(workflow)}/graph?bundle=${now.run.bundleId}` : null)
  // the reason a finished run did less than its steps promise
  const said = useGet<{ note?: string }>(now?.run.status === 'finished' ? `/api/runs/${now.run.id}/outcome` : null)
  // asked again whenever another step is done
  const data = useGet<Touch[]>(now?.nodes.length ? `/v1/runs/${now.run.id}/data?after=${now.nodes.length}-${now.run.status}` : null)
  if (!now || (waitBefore && !before)) return <Skeleton h={280} />
  const name = (id: string) => g.data?.ir.nodes[id]?.label ?? label(id) ?? labelOf(id)
  const key = (n: NodeRow) => `${n.nodeId} ${n.visit}`
  const old = new Map((before?.nodes ?? []).map((n) => [key(n), n]))
  const seen = new Set(now.nodes.map(key))
  const live = going(now.run.status)
  const rows = now.nodes.map((n) => {
    const o = old.get(key(n))
    const differs = !!before && (!o || o.status !== n.status || o.port !== n.port || JSON.stringify(o.output) !== JSON.stringify(n.output))
    return { n, o, differs }
  })
  const gone = live ? [] : (before?.nodes ?? []).filter((n) => !seen.has(key(n)))
  const different = rows.filter((r) => r.differs).length + gone.length
  const asked = now.reviews.find((r) => r.status === 'asked')
  // without another run to compare with, the last answer is what a person wants to see
  const last = rows.filter((r) => r.n.output !== null && r.n.output !== undefined).at(-1)?.n
  return (
    <div className="col" style={{ gap: 'var(--s3)' }}>
      <div className="pl-verdict" role="status">
        <StatusPill status={now.run.status} />
        <b>{live ? <><Spinner /> Running</> : !before ? plural(now.nodes.length, 'step') : different ? `${plural(different, 'step')} gave another answer` : 'Every step gave the same answer'}</b>
        <span className="small muted">{usd(now.run.costUsd)}{before ? `, was ${usd(before.run.costUsd)}` : ''}</span>
        <span className="grow" />
        {asked && <a href={`#/review/${asked.id}`}>Answer</a>}
        <a href={`#/runs/${now.run.id}`}>Open the run</a>
      </div>
      {before && <p className="small muted">Before is run <a href={`#/runs/${before.run.id}`}>{short(before.run.id)}</a>, {before.run.status}. After is run {short(now.run.id)}.</p>}
      {now.run.error && <Notice tone="bad"><span className="op-wrap">{now.run.error}</span></Notice>}
      {asked && <p>Waits for a person: {asked.question}</p>}
      {said.data?.note && <Notice tone="warn">{said.data.note}</Notice>}
      <ol className="pl-out">
        {rows.map(({ n, o, differs }) => (
          <li key={key(n)}>
            <details open={before ? differs : n === last} data-differs={differs || undefined}>
              <summary><b>{name(n.nodeId)}{n.visit > 1 ? ` (${n.visit})` : ''}</b><span className="small muted">{[n.status !== 'ok' && (n.status === 'running' && now.run.status === 'waiting' ? 'waiting' : n.status), n.port && n.port !== 'default' && `went to ${n.port}`, n.model && answerName(n.model), n.ms !== null && dur(n.ms)].filter(Boolean).join(', ')}</span>{before && <span className="pl-same" data-differs={differs || undefined}>{!o ? 'New' : differs ? 'Different' : 'Same'}</span>}</summary>
              {n.error && <p className="small op-wrap" style={{ color: 'var(--bad)' }}>{n.error}</p>}
              {canChange(n.nodeId) && <div><button type="button" className="sm quiet" onClick={() => onChange(n.nodeId)}>Change this step</button></div>}
              <Touches all={data.data} step={n.nodeId} visit={n.visit} />
              {before && o && differs ? <SideBySide before={o} after={n} /> : <Readable value={n.output} none={n.status === 'running' ? 'No answer yet.' : 'No answer was recorded.'} />}
            </details>
          </li>
        ))}
        {gone.map((n) => <li key={key(n)}><details data-differs><summary><b>{name(n.nodeId)}</b><span className="pl-same" data-differs>Did not run</span></summary><Readable value={n.output} title="Before" /></details></li>)}
      </ol>
      {!live && !rows.length && !now.run.error && <p className="muted">This run of {workflow} recorded no steps.</p>}
    </div>
  )
}

function SideBySide({ before, after }: { before: NodeRow; after: NodeRow }) {
  const [fields, setFields] = useState(false)
  const changes = useMemo(() => diffJson(before.output, after.output), [before, after])
  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      {fields ? <ChangeList changes={changes} /> : <div className="pl-two"><Readable title="Before" value={before.output} none="No answer." /><Readable title="After" value={after.output} none="No answer." /></div>}
      <button type="button" className="sm quiet" style={{ alignSelf: 'flex-start' }} aria-pressed={fields} onClick={() => setFields(!fields)}>{fields ? 'Show both answers' : 'Show only the changed fields'}</button>
    </div>
  )
}
