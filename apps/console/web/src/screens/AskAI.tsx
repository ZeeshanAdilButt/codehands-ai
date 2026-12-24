import { useEffect, useRef, useState } from 'react'
import { ApiError, GET, POST, PUT, getTenant, go, useGet, when } from '../api'
import { readDraft, writeDraft } from '../session-draft'
import { AskWith } from '../AskWith'
import { PhaseModels, usePhaseModels, type InterviewPhase } from '../PhaseModels'
import { Canvas, type Graph } from '../Canvas'
import { Button, Card, Chip, confirmDialog, EmptyState, Field, Icon, Input, LinkButton, InlineError, Loading, Notice, PageHeader, ProgressBar, Select, Skeleton, Textarea, Tooltip, toast, usePersisted, type IconName } from '../ui'
import { TurnProgress, clock } from '../TurnProgress'

interface Topic { id: string; label: string; required: boolean }
interface Question { id: string; topic: string; text: string; why?: string; status: 'open' | 'answered' | 'skipped'; answer?: string }
interface SpecChange { area: string; change: 'added' | 'removed' | 'changed'; id: string; fields?: string[]; text: string }
interface Message { id: string; role: 'owner' | 'builder' | 'system'; text: string; at: string; questionIds?: string[]; changes?: SpecChange[]; held?: string[] }
interface Changes { generatedBefore: boolean; changes: SpecChange[]; files: { path: string; status: 'new' | 'changed' | 'kept' }[]; rebuild: { id: string; label: string; files: string[] }[]; stale?: string[] }
interface Interview {
  handoffRevision?: string
  id: string; client: string; title: string; phase: 'describe' | 'asking' | 'review' | 'generated'; messages: Message[]; questions: Question[]
  topics: Record<string, { status: string; note?: string }>; spec: any; turn: number; generatedAt?: string; provider?: string; blueprint?: { name: string; title: string }
  session?: { provider: string; model?: string; id: string; turns: number }; lastTurn?: { provider: string; ms: number; mode: 'new session' | 'continued' | 'one-off'; promptChars: number }
}
interface View { interview: Interview; graph: Graph | null; graphError?: string; topics: Topic[]; can: { ok: boolean; blockers: string[]; gaps: string[]; partial: string[] }; built?: string[]; locked?: string[]; stale?: string[] }

const PHASE: Record<string, string> = { describe: 'Describing', asking: 'Asking questions', review: 'Ready to generate', generated: 'Files generated' }
const TOPIC_ICON: Record<string, IconName> = { known: 'checkCircle', partial: 'clock', skipped: 'skip', missing: 'plus' }
const TOPIC_WORD: Record<string, string> = { known: 'Known', partial: 'Partly known', skipped: 'Skipped, an assumption is noted', missing: 'Not discussed yet' }
const providerNames: Record<string, string> = { 'claude-cli': 'Claude Code', 'codex-cli': 'Codex', anthropic: 'Anthropic', deepseek: 'DeepSeek', openai: 'OpenAI', compatible: 'the compatible API', scripted: 'the script' }
const providerName = (p: string) => providerNames[p] ?? p
const newId = () => `iv-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
const plural = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`

/** What one turn, or everything since the last Generate, changed in the workflow. */
function ChangeList({ changes, summary }: { changes: SpecChange[]; summary: string }) {
  if (!changes.length) return null
  return (
    <details className="changes">
      <summary className="small">{summary}</summary>
      <ul className="small">
        {changes.map((c, i) => <li key={i} className={`ch-${c.change}`}><Icon name={c.change === 'added' ? 'plus' : c.change === 'removed' ? 'x' : 'pencil'} size={12} /> {c.text}</li>)}
      </ul>
    </details>
  )
}

export function AskList() {
  const list = useGet<any[]>('/api/interviews')
  const about = useGet<any>('/api/about')
  // kept for this browser tab until the interview starts, so a reload, Back or a failed start loses nothing
  const draftKey = `jiffy-new-interview:${getTenant()}`
  const [form, setForm] = useState(() => readDraft(draftKey, { client: '', text: '' }))
  const { client, text } = form
  useEffect(() => writeDraft(draftKey, form), [draftKey, form])
  const setClient = (v: string) => setForm((f) => ({ ...f, client: v }))
  const setText = (v: string) => setForm((f) => ({ ...f, text: v }))
  const [blueprint, setBlueprint] = useState(new URLSearchParams(location.hash.split('?')[1] ?? '').get('blueprint') ?? 'auto')
  const bps = useGet<any[]>('/v1/blueprints')
  const near = useGet<any[]>(text.trim().length > 12 ? `/v1/blueprints?q=${encodeURIComponent(text.trim())}` : null)
  const closest = near.data?.find((b) => b.score > 0)
  const choices = usePhaseModels()
  const [fallback, setProvider] = useState<string | null>(null)
  const selected = choices.pick('understand', fallback)
  const provider = selected.provider
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [id, setId] = useState(newId)

  const start = async () => {
    setBusy(true)
    setError(undefined)
    try {
      const v = await POST<View>('/api/interviews', { id, client: client || about.data?.workspace || 'client', ...selected, text, blueprint })
      writeDraft(draftKey, { client: '', text: '' })
      go(`/ask/${v.interview.id}`)
    } catch (e) {
      setError((e as Error).message)
      setId(newId())
    } finally {
      setBusy(false)
    }
  }
  const why = !text.trim() ? 'Describe the process first.' : !provider ? 'Pick an option under Ask with that is ready.' : ''

  return (
    <>
      <PageHeader title="Ask AI" description="Describe a business process. Code Hands AI asks questions, builds the workflow as you answer, and writes the files. You can stop and come back any time." />
      <div className="split">
        <Card title="New interview" description="Start with what happens today, in your own words. You do not need the right terms.">
          <form className="col" onSubmit={(e) => { e.preventDefault(); if (!why && !busy) void start() }}>
            <Field label="Client or project name" optional help="Names the client folder the files are written to."><Input type="text" value={client} onChange={(e) => setClient(e.target.value)} placeholder={about.data?.workspace ?? 'For example Demo'} /></Field>
            <Field label="What does the process do today?" help="Who starts it, what arrives, which systems are touched, who decides."><Textarea rows={6} value={text} onChange={(e) => setText(e.target.value)} placeholder="For example: orders arrive by email with spreadsheets attached. Someone types them into our ERP." /></Field>
            <Field label="Start from" help="A blueprint is a ready-made workflow. Ask AI changes it to fit what you describe."><Select value={blueprint} onChange={(e) => setBlueprint(e.target.value)}>
              <option value="auto">The closest blueprint{closest ? ` (${closest.title})` : ' (found from what you wrote)'}</option>
              <option value="none">Nothing: describe it from scratch</option>
              {(bps.data ?? []).map((b) => <option key={b.name} value={b.name}>{b.title}</option>)}
            </Select></Field>
            <PhaseModels choices={choices} phase="understand" />
            {!choices.routes.understand?.provider && <AskWith value={fallback} onChange={setProvider} />}
            {error && <Notice tone="bad" action={<Button size="sm" onClick={() => void start()}>Try again</Button>}>{error}</Notice>}
            <div className="row">
              <Button variant="primary" type="submit" icon="sparkles" loading={busy} disabled={!!why}>{busy ? 'Starting' : 'Start the interview'}</Button>
              {!busy && why && <span className="small muted">{why}</span>}
            </div>
            {busy && <TurnProgress id={id} provider={provider} continued={false} what="Reading your description" />}
            <p className="small muted">Ask AI knows the connectors you can use (Gmail, SMTP for sending, REST, SQL, HubSpot, Odoo, Business Central) and that PDF, Word and Excel files can be inputs.</p>
          </form>
        </Card>
        <Card title="Your interviews" description="Saved here, so you can pick one up later." flush>
          {!list.data ? <Loading what="interviews" /> : list.data.length === 0 ? <EmptyState icon="sparkles" title="No interview yet">The first one you start shows up here with how much Ask AI already knows.</EmptyState> : (
            <div className="list">
              {list.data.map((i) => (
                <a key={i.id} className="list-item" href={`#/ask/${i.id}`}>
                  <span className="col" style={{ gap: 2, minWidth: 0 }}>
                    <b>{i.title}</b>
                    <span className="small muted">{when(i.updatedAt)} · {i.steps} boxes · {i.known} of {i.topics} topics known</span>
                  </span>
                  <Chip status={i.phase === 'generated' ? 'success' : 'accent'}>{PHASE[i.phase]}</Chip>
                </a>
              ))}
            </div>
          )}
        </Card>
      </div>
    </>
  )
}

/** A long answer is shown short with a Show more button, and scrolls inside its own box when opened, so it never pushes the layout. */
function Said({ text, role }: { text: string; role: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > 600 || text.split('\n').length > 9
  return (
    <div className="col" style={{ gap: 4, maxWidth: '94%', alignItems: role === 'owner' ? 'flex-end' : 'flex-start' }}>
      <div className={`msg ${role} ${long ? (open ? 'long' : 'clamp') : ''}`} style={{ maxWidth: '100%' }}>{text}</div>
      {long && <button className="quiet sm" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? 'Show less' : 'Show all'}</button>}
    </div>
  )
}

interface Draft { text: string; answers: Record<string, string>; skips: Record<string, boolean> }
const EMPTY: Draft = { text: '', answers: {}, skips: {} }
type Try = { kind: 'turn'; body: unknown } | { kind: 'fix' }

export function AskInterview({ id }: { id: string }) {
  const [view, setView] = useState<View>()
  const [error, setError] = useState<{ text: string; retry: Try } | undefined>()
  const [loadErr, setLoadErr] = useState<string>()
  const choices = usePhaseModels()
  // empty: a normal reply, sent without a phase instruction and with the model chosen for Plan
  const [chosen, setChosen] = useState<InterviewPhase | ''>('')
  const phase = chosen || 'plan'
  const [fallback, setProvider] = useState<string | null>(null)
  const selected = choices.pick(phase, fallback)
  const provider = selected.provider
  const [busy, setBusy] = useState<'turn' | 'generate' | 'fix' | null>(null)
  // what is typed is kept in this browser as you type, so a closed tab or a failed send loses nothing
  const [draft, setDraft] = usePersisted<Draft>(`jiffy-draft:${id}`, EMPTY)
  const { text, answers, skips } = draft
  const [gen, setGen] = useState<any>()
  const [genError, setGenError] = useState<string>()
  const [pending, setPending] = useState<Changes>()
  const msgsRef = useRef<HTMLDivElement>(null)

  const load = () => {
    setLoadErr(undefined)
    GET<View>(`/api/interviews/${id}`).then((v) => {
      setView(v)
      setProvider((p) => p ?? v.interview.provider ?? null)
    }).catch((e) => setLoadErr((e as Error).message))
  }
  useEffect(load, [id])
  useEffect(() => {
    msgsRef.current?.scrollTo({ top: msgsRef.current.scrollHeight })
  }, [view?.interview.messages.length, busy, error])
  // what Generate would change now: refreshed after every turn, lock and Generate
  useEffect(() => {
    if (!view?.can.ok) return setPending(undefined)
    GET<Changes>(`/api/interviews/${id}/changes`).then(setPending).catch(() => setPending(undefined))
  }, [view?.interview.turn, view?.interview.generatedAt, view?.locked?.join(','), view?.can.ok])
  useEffect(() => {
    if (view?.interview.phase === 'generated' && !gen) POST(`/api/clients/${view.interview.client}/check`).then((check) => setGen({ check, report: null })).catch(() => {})
  }, [view?.interview.phase])

  if (loadErr) return <><PageHeader title="Ask AI" breadcrumbs={[{ label: 'Ask AI', href: '#/ask' }]} /><InlineError title="Could not open this interview" message={loadErr} onRetry={load} /></>
  if (!view) return <><PageHeader title="Ask AI" breadcrumbs={[{ label: 'Ask AI', href: '#/ask' }]} /><Skeleton h={480} /></>
  const iv = view.interview
  const open = iv.questions.filter((q) => q.status === 'open')
  const answered = open.filter((q) => answers[q.id]?.trim()).length
  const skipped = open.filter((q) => skips[q.id]).length
  const hasInput = !!text.trim() || answered > 0 || skipped > 0
  const hasDraft = hasInput || Object.values(answers).some((v) => v.trim())

  const apply = (v: View) => {
    setView(v)
    setDraft(EMPTY)
  }
  const fail = (e: unknown, retry: Try) => {
    const b = (e as ApiError).body
    if (b?.interview) setView(b as View)
    setError({ text: (e as Error).message, retry })
  }
  const bodyNow = () => ({
    ...selected, phase: chosen || undefined, text: text.trim() || undefined,
    answers: open.filter((q) => skips[q.id] || answers[q.id]?.trim()).map((q) => (skips[q.id] ? { questionId: q.id, skipped: true } : { questionId: q.id, text: answers[q.id] })),
  })

  const run = async (t: Try) => {
    setBusy(t.kind)
    setError(undefined)
    try {
      if (t.kind === 'turn') apply(await POST<View>(`/api/interviews/${id}/turn`, t.body))
      else {
        apply(await POST<View>(`/api/interviews/${id}/fix`, choices.pick('analyze', fallback ?? provider)))
        setGen(undefined)
        toast('The builder revised the workflow. Generate again to write the files.')
      }
    } catch (e) {
      fail(e, t)
    } finally {
      setBusy(null)
    }
  }
  const send = () => void run({ kind: 'turn', body: bodyNow() })
  const fix = () => void run({ kind: 'fix' })

  const unsettled = [
    view.can.gaps.length ? `Not discussed yet: ${view.can.gaps.join(', ')}.` : '',
    view.can.partial.length ? `Only partly known: ${view.can.partial.join(', ')}.` : '',
  ].filter(Boolean).join(' ')

  const generate = async () => {
    if (unsettled && !(await confirmDialog({ title: 'Generate with open topics?', body: `${unsettled} These are listed in the README.`, confirmLabel: 'Generate anyway', cancelLabel: 'Keep answering' }))) return
    // accepted code is frozen: changing the contract of a built box needs the owner's yes, and the box is built again after
    const hit = pending?.rebuild ?? []
    if (hit.length && !(await confirmDialog({
      title: 'Change the contract of built code?',
      body: `The accepted code of ${hit.map((b) => b.label).join(', ')} was written and checked for the current contract. Generate will change ${hit.flatMap((b) => b.files).join(', ')}, and ${hit.length > 1 ? 'these boxes need' : 'this box needs'} a new build before the workflow can be trusted again.`,
      confirmLabel: 'Change it, I will build again', cancelLabel: 'Keep the contract',
    }))) return
    setBusy('generate')
    setGenError(undefined)
    try {
      const g = await POST(`/api/interviews/${id}/generate`, hit.length ? { rebuild: hit.map((b) => b.id) } : undefined)
      setGen(g)
      setView(await GET<View>(`/api/interviews/${id}`))
      toast(g.report.written.length ? `Wrote ${plural(g.report.written.length, 'file')} to ${g.report.dir}` : 'Nothing changed, so no file was written.')
    } catch (e) {
      setGenError((e as Error).message)
    } finally {
      setBusy(null)
    }
  }

  const known = Object.values(iv.topics).filter((t) => t.status === 'known').length
  const check = gen?.check
  const continued = iv.session?.provider === provider && !!iv.session?.id && (!selected.model || selected.model === iv.session.model)
  const boxes = iv.spec.steps.length + (iv.spec.trigger ? 1 : 0)
  const sendLabel = answered + skipped > 0 ? `Send ${[answered ? `${answered} answer${answered > 1 ? 's' : ''}` : '', skipped ? `${skipped} skip${skipped > 1 ? 's' : ''}` : '', text.trim() ? 'a note' : ''].filter(Boolean).join(', ')}` : 'Send'

  const locked = new Set(view.locked ?? [])
  const built = new Set(view.built ?? [])
  const stale = new Set(view.stale ?? [])
  const labelOf = (box: string) => iv.spec.steps.find((s: any) => s.id === box)?.label ?? box
  const toggleLock = async (box: string) => {
    try {
      setView(await PUT<View>(`/api/interviews/${id}/lock`, { box, locked: !locked.has(box) }))
    } catch (e) {
      toast((e as Error).message)
    }
  }

  const setAnswer = (qid: string, v: string) => setDraft({ ...draft, answers: { ...answers, [qid]: v } })
  const setSkip = (qid: string, v: boolean) => setDraft({ ...draft, skips: { ...skips, [qid]: v } })

  return (
    <>
      <PageHeader title={iv.title} breadcrumbs={[{ label: 'Ask AI', href: '#/ask' }, { label: iv.client }]}
        description={iv.blueprint ? `Started from the ${iv.blueprint.title} blueprint.` : undefined}
        actions={<><Chip status={iv.phase === 'generated' ? 'success' : 'accent'}>{PHASE[iv.phase]}</Chip>{iv.generatedAt && <a href={`#/clients/${iv.client}`}><Button size="sm" iconRight="arrowRight">Open client folder</Button></a>}</>} />
      <div className="workbench">
        <section className="card wb-chat" aria-label="Conversation">
          <div className="msgs" ref={msgsRef} tabIndex={0} aria-live="polite" aria-label="Conversation so far">
            {iv.handoffRevision && !iv.messages.length && <div className="turn builder">
              <b>Continuing from the saved workflow</b>
              <p>{iv.spec.summary || iv.title}</p>
              <p>{iv.spec.steps.length} steps · {iv.spec.tests.length} planned tests · {view.locked?.length ?? 0} locked steps</p>
              <p>Review the plan and describe the next change. Your selected model receives the specification and checklist when you send your message.</p>
            </div>}
            {iv.messages.map((m) => (
              <div key={m.id} className={`turn ${m.role}`}>
                <span className="turn-who">{m.role === 'owner' ? 'You' : 'Code Hands AI'}</span>
                <Said text={m.text} role={m.role} />
                {m.held?.length ? <span className="small muted held"><Icon name="lock" size={12} /> Not changed because {m.held.length > 1 ? 'they are' : 'it is'} locked: {m.held.map(labelOf).join(', ')}. Unlock it under Locked boxes to let the builder change it.</span> : null}
                {m.changes && <ChangeList changes={m.changes} summary={`Changed ${plural(m.changes.length, 'thing')} in the workflow`} />}
                {m.questionIds?.map((qid) => {
                  const q = iv.questions.find((x) => x.id === qid)
                  if (!q) return null
                  const isOpen = q.status === 'open'
                  const skip = !!skips[q.id]
                  return (
                    <div key={q.id} className={`qcard ${isOpen ? '' : 'done'} ${skip ? 'skipped' : ''}`} style={{ width: '100%' }}>
                      <div className="qcard-head">
                        <b>{q.text}</b>
                        <Chip status={isOpen ? 'accent' : q.status === 'answered' ? 'success' : undefined}>{view.topics.find((t) => t.id === q.topic)?.label ?? q.topic}</Chip>
                      </div>
                      {q.why && <span className="small muted">{q.why}</span>}
                      {isOpen ? (
                        <>
                          {!skip && <Textarea rows={2} aria-label={`Answer: ${q.text}`} value={answers[q.id] ?? ''} onChange={(e) => setAnswer(q.id, e.target.value)} placeholder="Your answer, in your own words" />}
                          <div className="qcard-foot">
                            {skip ? <span className="small muted">Skipped. The builder will note an assumption.</span> : <span className="small muted">{(answers[q.id] ?? '').trim() ? 'Ready to send.' : 'Not sure yet? You can skip it.'}</span>}
                            <Button size="sm" variant="quiet" icon={skip ? 'undo' : 'skip'} onClick={() => setSkip(q.id, !skip)} aria-pressed={skip}>{skip ? 'Undo skip' : 'Skip'}</Button>
                          </div>
                        </>
                      ) : (
                        <span className="small">{q.status === 'skipped' ? 'Skipped. The builder noted an assumption.' : q.answer}</span>
                      )}
                    </div>
                  )
                })}
              </div>
            ))}
            {(busy === 'turn' || busy === 'fix') && <TurnProgress id={id} provider={provider} continued={continued} what={busy === 'fix' ? 'Revising the workflow' : 'Thinking'} />}
            {error && !busy && (
              <div className="msg err" role="alert">
                <span className="row" style={{ gap: 'var(--s2)' }}><Icon name="alertCircle" size={16} /><b>That did not go through</b></span>
                <span>{error.text}</span>
                <span className="small">Nothing you typed was lost.</span>
                <Button size="sm" icon="refresh" onClick={() => void run(error.retry)}>Try again</Button>
              </div>
            )}
          </div>

          <div className="composer">
            <Field label={open.length ? "Anything else to add? (optional)" : "Add something, correct something, or answer in your own words"}>
              <Textarea rows={2} value={text} onChange={(e) => setDraft({ ...draft, text: e.target.value })} placeholder="Write here" onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && hasInput && !busy && provider && send()} />
            </Field>
            <div className="row">
              <Select aria-label="Current phase" disabled={!!busy} value={chosen} onChange={e => setChosen(e.target.value as InterviewPhase | '')}>
                <option value="">Normal reply</option><option value="understand">Understand</option><option value="plan">Plan</option><option value="analyze">Analyze</option>
              </Select>
              <PhaseModels choices={choices} phase={phase} client={iv.client} />
            </div>
            {!choices.routes[phase]?.provider && <AskWith value={fallback} onChange={setProvider} compact />}
            {provider && iv.provider && provider !== iv.provider && <span className="small muted">The new provider receives the plan, checklist, question history and recent messages. The previous provider’s session stays separate.</span>}
            {iv.lastTurn && !busy && <span className="small muted" data-testid="last-turn" title={iv.lastTurn.mode === 'continued' ? 'It continued the conversation and sent only what changed.' : iv.lastTurn.mode === 'new session' ? 'It started a conversation, so later turns send only what changed.' : 'This provider gets the whole context every turn.'}>Last answer took {clock(iv.lastTurn.ms)} with {providerName(iv.lastTurn.provider)}.</span>}
            <div className="composer-row">
              <span className="saved-note">{hasDraft ? <><Icon name="check" size={12} />Draft saved on this computer</> : !provider ? 'Pick an option under Ask with that is ready.' : !hasInput ? 'Answer a question or write something to send it.' : 'Ctrl+Enter sends.'}</span>
              <Button variant="primary" icon="send" loading={busy === 'turn'} disabled={!!busy || !hasInput || !provider} onClick={send}>{sendLabel}</Button>
            </div>
          </div>
        </section>

        <div className="wb-side">
          <Card title="What is known" actions={<><span className="row" style={{ gap: 'var(--s2)' }}><span style={{ width: 80 }}><ProgressBar value={known} max={view.topics.length} label="Topics known" /></span><Chip status={known === view.topics.length ? 'success' : 'accent'}>{known} of {view.topics.length}</Chip></span></>}>
            <ul className="topic-rail" aria-label="Topics">
              {view.topics.map((t) => {
                const s = iv.topics[t.id]
                return (
                  <li key={t.id} style={{ listStyle: 'none' }}>
                    <Tooltip text={`${TOPIC_WORD[s.status] ?? s.status}${s.note ? `. ${s.note}` : ''}`}>
                      <span className={`rail-item ${s.status}`} tabIndex={0} aria-label={`${t.label}: ${TOPIC_WORD[s.status] ?? s.status}${s.note ? `. ${s.note}` : ''}`}>
                        <Icon name={TOPIC_ICON[s.status] ?? 'plus'} size={12} />{t.label}{!t.required && <span className="muted"> (optional)</span>}
                      </span>
                    </Tooltip>
                  </li>
                )
              })}
            </ul>
          </Card>

          {iv.spec.steps.length > 0 && (
            <details className="card locks">
              <summary className="small"><Icon name="lock" size={12} /> Locked boxes: {locked.size ? [...locked].map(labelOf).join(', ') : 'none'}</summary>
              <p className="small muted">The builder cannot change, remove or rewire a locked box. A box whose code is built is locked until you unlock it.</p>
              <ul className="lock-list">
                {iv.spec.steps.map((s: any) => (
                  <li key={s.id}>
                    <span>{s.label} <span className="muted">({s.id})</span>{built.has(s.id) && (stale.has(s.id) ? <Chip status="warning">needs a new build</Chip> : <Chip status="success">built</Chip>)}</span>
                    <Button size="sm" variant="quiet" icon={locked.has(s.id) ? 'lock' : 'unlock'} aria-pressed={locked.has(s.id)} onClick={() => void toggleLock(s.id)}>{locked.has(s.id) ? 'Locked' : 'Lock'}</Button>
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="col" style={{ gap: 'var(--s1)', flex: '1 1 0', minHeight: 0 }}>
            <span className="small muted">The workflow so far, {boxes} box{boxes === 1 ? '' : 'es'}. Drag boxes to move them, or use Full screen.</span>
            {view.graph && view.graph.nodes.length ? <Canvas graph={view.graph} fill layoutKey={`iv:${id}`} /> : <Card flush><EmptyState icon="workflow" title="Nothing to draw yet">Boxes appear here as you answer.</EmptyState></Card>}
            {view.graphError && <span className="small muted">The picture is paused: {view.graphError}</span>}
          </div>

          <Card title="Generate the files" style={{ maxHeight: '36%' }}>
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: 'var(--s3)' }}>
              {!view.can.ok ? <p className="muted small">{view.can.blockers.join(' ')}</p> : (
                <p className="muted small">{unsettled ? `${unsettled} You can generate now and these are listed in the README.` : 'Everything required is known.'}</p>
              )}
              <span className="row" style={{ flexWrap: 'nowrap' }}>
                {genError && <Button size="sm" onClick={generate}>Try again</Button>}
                <Button variant={check?.ok && !pending?.changes.length ? undefined : 'primary'} icon="file" loading={busy === 'generate'} disabled={!view.can.ok || !!busy} onClick={generate}>{busy === 'generate' ? 'Writing' : iv.generatedAt ? 'Generate again' : 'Generate files'}</Button>
              </span>
            </div>
            {genError && <Notice tone="bad">{genError}</Notice>}
            {pending?.generatedBefore && (
              pending.changes.length || pending.files.length ? (
                <div className="col" style={{ gap: 'var(--s1)' }}>
                  <ChangeList changes={pending.changes} summary={`Since the last Generate: ${plural(pending.changes.length, 'change')}`} />
                  {pending.files.length > 0 && <p className="small muted">Generate would write {pending.files.filter((f) => f.status !== 'kept').map((f) => f.path).join(', ') || 'nothing'}{pending.files.some((f) => f.status === 'kept') ? `, and keep your edits in ${pending.files.filter((f) => f.status === 'kept').map((f) => f.path).join(', ')}` : ''}. Every other file stays as it is.</p>}
                </div>
              ) : <p className="small muted">Nothing changed since the last Generate.</p>
            )}
            {pending?.rebuild.length ? <Notice tone="warn">The accepted code of {pending.rebuild.map((b) => b.label).join(', ')} is frozen, and these changes would rewrite its contract. Generate asks first; if you agree, build {pending.rebuild.length > 1 ? 'them' : 'it'} again after Generate.</Notice> : null}
            {view.stale?.length ? <Notice tone="warn">Build again: the contract of {view.stale.map(labelOf).join(', ')} changed after its code was accepted.</Notice> : null}
            {gen?.report && (
              <p className="small muted">Wrote {gen.report.written.length} files to <code>{gen.report.dir}</code>{gen.report.kept.length ? `. Kept your edits in: ${gen.report.kept.join(', ')}` : ''}.</p>
            )}
            {check && (
              check.ok ? (
                <Notice tone="good" action={<LinkButton size="sm" variant="primary" href={`#/clients/${iv.client}`} iconRight="arrowRight">{check.needsCode.length ? `Open the client folder and build the box${check.needsCode.length > 1 ? 'es' : ''}` : 'Open the client folder'}</LinkButton>}>The compiler accepts the workflow.{check.needsCode.length ? ` ${check.needsCode.length} box${check.needsCode.length > 1 ? 'es need' : ' needs'} code: ${check.needsCode.map((n: any) => n.label ?? n.nodeId).join(', ')}.` : ''}</Notice>
              ) : (
                <div className="col">
                  <Notice tone="bad">The compiler found {check.errors.length} problem{check.errors.length > 1 ? 's' : ''}.</Notice>
                  <ul style={{ margin: 0, paddingLeft: 'var(--s4)' }}>
                    {check.errors.map((e: any, i: number) => (
                      <li key={i}>{e.text}{e.hint && <span className="muted"> {e.hint}</span>}</li>
                    ))}
                  </ul>
                  <div className="row"><Button loading={busy === 'fix'} disabled={!!busy || !provider} onClick={fix}>{busy === 'fix' ? 'Asking' : 'Ask the builder to fix this'}</Button></div>
                </div>
              )
            )}
          </Card>
        </div>
      </div>
    </>
  )
}
