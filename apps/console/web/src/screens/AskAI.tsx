import { useEffect, useRef, useState } from 'react'
import { ApiError, GET, POST, PUT, getTenant, go, useGet, when } from '../api'
import { browserShell } from '../browser-shell'
import { readDraft, writeDraft } from '../session-draft'
import { AskWith } from '../AskWith'
import { PhaseModels, usePhaseModels, type InterviewPhase } from '../PhaseModels'
import { Canvas, type Graph } from '../Canvas'
import { Button, Card, Chip, confirmDialog, EmptyState, Field, Icon, Input, LinkButton, InlineError, Loading, Notice, PageHeader, ProgressBar, Select, Skeleton, toast, usePersisted, type IconName } from '../ui'
import { resumeOf, stateOf, type SavedInterview } from '../resume'
import { cannotChange, conversationOf, folderOf, nameProblem, suggestName, type RebuildCheck } from '../ask-start'
import { SpokenTextarea } from '../SpokenTextarea'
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

const PHASE: Record<string, string> = { describe: 'Tell it about the work.', asking: 'It still has questions.', review: 'Enough is known to write the workflow.', generated: 'The workflow is written.' }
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

interface Ready { name: string; title: string; summary: string; score?: number }

export function AskList() {
  const list = useGet<SavedInterview[]>('/api/interviews')
  const about = useGet<{ workspace: string }>('/api/about')
  const folders = useGet<{ name: string }[]>('/api/clients')
  const projects = useGet<{ current: { name: string; key: string; blueprint: string | null } | null }>('/api/projects')
  // kept for this browser tab until the interview starts, so a reload, Back or a failed start loses nothing
  const draftKey = `jiffy-new-interview:${getTenant()}`
  const [form, setForm] = useState(() => readDraft(draftKey, { client: '', text: '', into: '' }))
  const { client, text } = form
  useEffect(() => writeDraft(draftKey, form), [draftKey, form])
  const set = (patch: Partial<typeof form>) => setForm((f) => ({ ...f, ...patch }))
  // a link from Blueprints names its start, so it is about a new workflow whatever was picked here before
  const linked = new URLSearchParams(location.hash.split('?')[1] ?? '').get('blueprint')
  const [chosen, setBlueprint] = useState(linked)
  // a link from a workflow is about changing that one
  const change = new URLSearchParams(location.hash.split('?')[1] ?? '').get('into')
  useEffect(() => { if (change) set({ into: change }) }, [change])
  useEffect(() => { if (linked) set({ into: '' }) }, [linked])
  const bps = useGet<Ready[]>('/v1/blueprints')
  const near = useGet<Ready[]>(text.trim().length > 12 ? `/v1/blueprints?q=${encodeURIComponent(text.trim())}` : null)
  const closest = text.trim().length > 12 ? near.data?.find((b) => b.score! > 0) : undefined
  const saved = list.data ?? []
  const mine = folders.data ?? []
  // the start picked with a new project counts for its first workflow, until something else is picked here
  const blueprint = chosen ?? ((folders.data && !mine.length && projects.data?.current?.blueprint) || 'auto')
  const into = mine.find((w) => w.name === form.into)
  const before = into && conversationOf(saved, into.name)
  const choices = usePhaseModels()
  const [fallback, setProvider] = useState<string | null>(null)
  const phase = into ? 'plan' : 'understand'
  const selected = choices.pick(phase, fallback)
  const provider = selected.provider
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [id, setId] = useState(newId)
  // the answer can come after the owner went to another screen or project, and then it must not pull them back here
  const here = useRef(true)
  useEffect(() => { here.current = true; return () => { here.current = false } }, [])

  // a plan that no longer fits the files cannot be changed by asking, and that is said before anything is typed
  const [plan, setPlan] = useState<{ of: string; check: RebuildCheck }>()
  useEffect(() => {
    if (into) GET<RebuildCheck>(`/api/clients/${encodeURIComponent(into.name)}/rebuild-check`).then((check) => setPlan({ of: into.name, check })).catch(() => {})
  }, [into?.name])
  const stuck = into && plan?.of === into.name ? cannotChange(plan.check, !!before) : undefined

  const names = { folders: mine.map((w) => w.name), conversations: saved.map((i) => i.client) }
  const picked = blueprint === 'auto' ? closest : bps.data?.find((b) => b.name === blueprint)
  const name = client.trim() || suggestName({ text, start: picked?.title, taken: [...names.folders, ...names.conversations] })
  const problem = into ? undefined : nameProblem(client, names)

  const start = async () => {
    setBusy(true)
    setError(undefined)
    try {
      let at = id
      if (into) {
        at = before?.id ?? (await POST<{ id: string }>(`/api/clients/${encodeURIComponent(into.name)}/continue`, { projectKey: projects.data?.current?.key })).id
        setId(at)
        await POST<View>(`/api/interviews/${at}/turn`, { ...selected, text })
      } else await POST<View>('/api/interviews', { id, client: name, ...selected, text, blueprint })
      writeDraft(draftKey, { client: '', text: '', into: '' })
      if (here.current) go(`/ask/${at}`)
    } catch (e) {
      setError((e as Error).message)
      setId(newId())
      // what was started is in the list now, and the next try goes on with it
      if (into) list.reload()
    } finally {
      setBusy(false)
    }
  }
  const loading = !list.data || !folders.data
  const why = stuck || problem ? (problem ? 'Change the name first.' : 'Pick another workflow, or a new one.') : !text.trim() ? (into ? 'Describe the change first.' : 'Describe the work first.') : !provider ? 'Pick who answers first.' : loading ? 'Loading your workflows.' : ''
  const titleOf = (folder: string) => conversationOf(saved, folder)?.title ?? folder
  const where = projects.data?.current?.name

  return (
    <>
      <PageHeader title="Ask AI" description="Describe the work, answer a few questions, and get a workflow you can try." />
      <div className="ask">
        <form className="ask-new" aria-label="Describe your work" onSubmit={(e) => { e.preventDefault(); if (!why && !busy) void start() }}>
          {mine.length > 0 && (
            <Field label="Add it to" className="ask-into" help={into ? (before ? `Goes on with your conversation from ${when(before.updatedAt)}. The files change when you write the workflow again.` : 'Starts from the saved plan of this workflow. The files change when you write the workflow again.') : undefined}>
              <Select value={into?.name ?? ''} disabled={busy} onChange={(e) => { set({ into: e.target.value }); setError(undefined) }}>
                <option value="">A new workflow</option>
                <optgroup label="Change one you have">
                  {mine.map((w) => <option key={w.name} value={w.name}>{titleOf(w.name)}{folderOf(titleOf(w.name)) === w.name ? '' : ` (${w.name})`}</option>)}
                </optgroup>
              </Select>
            </Field>
          )}
          {stuck && into && <Notice tone="warn" action={<LinkButton size="sm" href={`#/clients/${encodeURIComponent(into.name)}?tab=canvas`}>Open its steps</LinkButton>}>{stuck}</Notice>}
          <div className="ask-what"><label htmlFor="ask-what">{into ? 'What should change?' : 'What work should run by itself?'}</label>
            <SpokenTextarea id="ask-what" rows={6} value={text} onText={(v) => set({ text: v })} busy={busy} placeholder={into ? 'For example: when the total is above 5,000, ask the sales manager before the order is created.' : 'Say what comes in, what happens to it today, which systems are used and who decides.'} />
          </div>
          {!text.trim() && !into && (
            <div className="ask-try"><span className="small muted">For example</span>{EXAMPLES.map(([name, says]) => <button key={name} type="button" className="sm" onClick={() => set({ text: says })}>{name}</button>)}</div>
          )}
          {!into && (
            <div className="ask-facts">
              <Field label="Start from" help={picked ? picked.summary : blueprint === 'none' ? 'Every step is worked out from your description.' : text.trim().length > 12 && near.data ? 'No ready-made workflow is close, so every step is worked out from your description.' : 'The closest ready-made workflow is picked once you describe the work.'}>
                <Select value={blueprint} onChange={(e) => setBlueprint(e.target.value)}>
                  <option value="auto">{closest ? `Best match: ${closest.title}` : 'Best match for my description'}</option>
                  <option value="none">None, a blank start</option>
                  <optgroup label="Ready-made workflows">{(bps.data ?? []).map((b) => <option key={b.name} value={b.name}>{b.title}</option>)}</optgroup>
                </Select>
              </Field>
              <Field label="Name" error={problem} help={text.trim() || client.trim() || picked ? <>Saved as <code>{folderOf(name)}</code>{where ? <> in the project {where}</> : null}{about.data ? <>, for {about.data.workspace}</> : null}.</> : 'Left empty, it gets a name from your description.'}>
                <Input type="text" value={client} onChange={(e) => set({ client: e.target.value })} placeholder={text.trim() || picked ? name : 'For example Orders by email'} />
              </Field>
            </div>
          )}
          <PhaseModels choices={choices} phase={phase} short />
          {!choices.routes[phase]?.provider && <AskWith value={fallback} onChange={setProvider} compact />}
          {error && <Notice tone="bad" action={<Button size="sm" onClick={() => void start()}>Try again</Button>}>{error}</Notice>}
          <div className="row">
            <Button variant="primary" size="lg" type="submit" loading={busy} disabled={!!why}>{busy ? 'Starting' : into ? 'Ask for this change' : 'Start'}</Button>
            {!busy && why && <span className="small muted">{why}</span>}
          </div>
          {busy && <TurnProgress id={id} provider={provider} continued={!!before} what={into ? 'Reading your change' : 'Reading your description'} />}
          <p className="small muted">{browserShell() ? 'Here a workflow runs with pretend systems. In the desktop app or on your own server it' : 'It'} can work with Gmail and other mail, web APIs, SQL databases, HubSpot, Odoo and Business Central, and read PDF, Word and Excel files.</p>
        </form>
        <section className="ask-list" aria-labelledby="ask-list-t">
          <h2 id="ask-list-t">Pick up where you left off</h2>
          {!list.data ? <Loading what="conversations" /> : saved.length === 0 ? <p className="small muted">Each conversation is saved here, so you can stop and come back.</p> : (
            <div className="list">
              {saved.map((i) => {
                const to = resumeOf(i)
                return (
                  <div key={i.id} className="list-item ask-saved">
                    <a href={`#/ask/${i.id}`}><b>{i.title}</b><span className="small muted">{i.client}: {stateOf(i)}, {when(i.updatedAt)}</span></a>
                    {to.ask && <LinkButton size="sm" href={to.href}>{to.label}</LinkButton>}
                  </div>
                )
              })}
            </div>
          )}
        </section>
      </div>
    </>
  )
}

/** Three descriptions to start from, so an empty page is not the first thing a person has to beat. */
const EXAMPLES: [string, string][] = [
  ['Orders by email', 'Orders arrive by email, often with a spreadsheet or PDF attached. Someone reads them, checks that we stock the items, and types the order into our ERP. Orders over 10,000 are checked by the order desk first.'],
  ['Support questions', 'Customers write to our support address. Someone decides what the message is about and how urgent it is, answers the common questions, and passes the rest to the right person.'],
  ['Supplier invoices', 'Supplier invoices arrive as PDF files. Finance checks the supplier, the amounts and the purchase order, then books the invoice. Anything that does not match is looked at by a person.'],
]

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
    const box = msgsRef.current
    if (!box) return
    // the first question that waits for an answer comes into view, and otherwise the newest message
    const first = busy || error ? null : box.querySelector('.qcard:not(.done)')
    box.scrollTo({ top: first ? box.scrollTop + first.getBoundingClientRect().top - box.getBoundingClientRect().top : box.scrollHeight })
  }, [view?.interview.messages.length, busy, error])
  // what Generate would change now: refreshed after every turn, lock and Generate
  useEffect(() => {
    if (!view?.can.ok) return setPending(undefined)
    GET<Changes>(`/api/interviews/${id}/changes`).then(setPending).catch(() => setPending(undefined))
  }, [view?.interview.turn, view?.interview.generatedAt, view?.locked?.join(','), view?.can.ok])
  useEffect(() => {
    if (view?.interview.phase === 'generated' && !gen) POST(`/api/clients/${view.interview.client}/check`).then((check) => setGen({ check, report: null })).catch(() => {})
  }, [view?.interview.phase])

  if (loadErr) return <><PageHeader title="Ask AI" breadcrumbs={[{ label: 'Ask AI', href: '#/ask' }]} /><InlineError title="Could not open this conversation" message={loadErr} onRetry={load} /></>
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
        toast('Ask AI changed the workflow. Write it again to save the files.')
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
    if (unsettled && !(await confirmDialog({ title: 'Write it with open topics?', body: `${unsettled} They are listed in the README.`, confirmLabel: 'Write it anyway', cancelLabel: 'Keep answering' }))) return
    // accepted code is frozen: changing the contract of a built box needs the owner's yes, and the box is built again after
    const hit = pending?.rebuild ?? []
    if (hit.length && !(await confirmDialog({
      title: 'Change a step that is already built?',
      body: `The code of ${hit.map((b) => b.label).join(', ')} was written and checked for what goes in and out of it now. This changes ${hit.flatMap((b) => b.files).join(', ')}, so ${hit.length > 1 ? 'these steps have' : 'this step has'} to be built again before you use the workflow.`,
      confirmLabel: 'Change it, I will build again', cancelLabel: 'Keep it as it is',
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

  const sendButton = <Button variant="primary" loading={busy === 'turn'} disabled={!!busy || !hasInput || !provider} onClick={send}>{sendLabel}</Button>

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
        description={`${PHASE[iv.phase]}${iv.blueprint ? ` Started from the ${iv.blueprint.title} blueprint.` : ''}`}
        actions={iv.generatedAt && <LinkButton variant="primary" icon="play" href={`#/clients/${iv.client}`}>Try the workflow</LinkButton>} />
      <div className="workbench">
        <section className="wb-chat" aria-label="Conversation">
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
                {m.held?.length ? <span className="small muted held"><Icon name="lock" size={12} /> Not changed because {m.held.length > 1 ? 'they are' : 'it is'} locked: {m.held.map(labelOf).join(', ')}. Unlock it under Locked steps to let Ask AI change it.</span> : null}
                {m.changes && <ChangeList changes={m.changes} summary={`Changed ${plural(m.changes.length, 'thing')} in the workflow`} />}
                {m.questionIds?.map((qid) => {
                  const q = iv.questions.find((x) => x.id === qid)
                  if (!q) return null
                  const isOpen = q.status === 'open'
                  const skip = !!skips[q.id]
                  const skipButton = <Button size="sm" variant="quiet" onClick={() => setSkip(q.id, !skip)} aria-pressed={skip}>{skip ? 'Undo skip' : 'Skip'}</Button>
                  return (
                    <div key={q.id} className={`qcard ${isOpen ? '' : 'done'} ${skip ? 'skipped' : ''}`} style={{ width: '100%' }}>
                      <div className="qcard-head">
                        <b>{q.text}</b>
                      </div>
                      {q.why && <span className="small muted">{q.why}</span>}
                      {isOpen ? (
                        <>
                          {!skip && <SpokenTextarea rows={2} end={skipButton} aria-label={`Answer: ${q.text}`} value={answers[q.id] ?? ''} onText={(v) => setAnswer(q.id, v)} busy={!!busy} placeholder="Your answer, in your own words" />}
                          {skip && <div className="qcard-foot"><span className="small muted">Skipped. It will note what it assumed.</span>{skipButton}</div>}
                        </>
                      ) : (
                        <span className="small">{q.status === 'skipped' ? 'Skipped. What it assumed is noted.' : q.answer}</span>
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
            <SpokenTextarea rows={2} aria-label={open.length ? 'Anything else to add? (optional)' : 'Add something or correct something'} end={sendButton} value={text} onText={(v) => setDraft({ ...draft, text: v })} busy={!!busy} placeholder={open.length ? 'Anything else to add? (optional)' : 'Add something or correct something'} onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && hasInput && !busy && provider && send()} />
            <div className="row composer-with">
              <Select aria-label="Current phase" disabled={!!busy} value={chosen} onChange={e => setChosen(e.target.value as InterviewPhase | '')}>
                <option value="">Normal reply</option><option value="understand">Understand</option><option value="plan">Plan</option><option value="analyze">Analyze</option>
              </Select>
              <PhaseModels choices={choices} phase={phase} client={iv.client} short />
            </div>
            {!choices.routes[phase]?.provider && <AskWith value={fallback} onChange={setProvider} compact />}
            {provider && iv.provider && provider !== iv.provider && <span className="small muted">The new provider receives the plan, checklist, question history and recent messages. The previous provider’s session stays separate.</span>}
            <div className="composer-row">
            {iv.lastTurn && !busy && <span className="saved-note" data-testid="last-turn" title={iv.lastTurn.mode === 'continued' ? 'It continued the conversation and sent only what changed.' : iv.lastTurn.mode === 'new session' ? 'It started a conversation, so later turns send only what changed.' : 'This provider gets the whole context every turn.'}>Last answer took {clock(iv.lastTurn.ms)} with {providerName(iv.lastTurn.provider)}.</span>}
            <span className="saved-note">{hasDraft ? <><Icon name="check" size={12} />Draft saved on this computer</> : !provider ? 'Pick who answers first.' : !hasInput ? 'Answer a question or write something.' : 'Ctrl+Enter sends.'}</span>
            </div>
          </div>
        </section>

        <div className="wb-side">
          <div className="wb-known">
            <details>
              <summary><b>{known} of {view.topics.length} topics known</b><ProgressBar value={known} max={view.topics.length} label="Topics known" /></summary>
              <ul className="topic-list" aria-label="Topics">
                {view.topics.map((t) => {
                  const s = iv.topics[t.id]
                  return <li key={t.id} data-s={s.status}><Icon name={TOPIC_ICON[s.status] ?? 'plus'} size={14} /><span><b>{t.label}</b><span className="muted"> {s.note || `${TOPIC_WORD[s.status] ?? s.status}${t.required ? '' : ', optional'}`}</span></span></li>
                })}
              </ul>
            </details>
            {iv.spec.steps.length > 0 && (
              <details className="locks">
                <summary>Locked steps: {locked.size ? [...locked].map(labelOf).join(', ') : 'none'}</summary>
                <p className="small muted">Ask AI cannot change, remove or reconnect a locked step. A step whose code is built is locked until you unlock it.</p>
                <ul className="lock-list">
                  {iv.spec.steps.map((s: any) => (
                    <li key={s.id}>
                      <span>{s.label}{built.has(s.id) && (stale.has(s.id) ? <Chip status="warning">Build it again</Chip> : <span className="small muted">built</span>)}</span>
                      <Button size="sm" variant="quiet" icon={locked.has(s.id) ? 'lock' : 'unlock'} aria-pressed={locked.has(s.id)} onClick={() => void toggleLock(s.id)}>{locked.has(s.id) ? 'Locked' : 'Lock'}</Button>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </div>

          <div className="col" style={{ gap: 'var(--s1)', flex: '1 1 0', minHeight: 0 }} aria-label={`The workflow so far, ${plural(boxes, 'step')}`} role="group">
            {view.graph && view.graph.nodes.length ? <Canvas graph={view.graph} fill layoutKey={`iv:${id}`} /> : <Card flush><EmptyState title="The workflow is drawn here">Steps appear as you answer.</EmptyState></Card>}
            {view.graphError && <span className="small muted">The picture is paused: {view.graphError}</span>}
          </div>

          <section className="wb-write" aria-label="Write the workflow">
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'nowrap', gap: 'var(--s4)' }}>
              {!view.can.ok ? <p className="muted small">{view.can.blockers.join(' ')}</p> : (
                <p className="muted small">{unsettled ? `${unsettled} You can write it now, the open points are listed in the README.` : 'Everything that is needed is known.'}</p>
              )}
              <span className="row" style={{ flexWrap: 'nowrap' }}>
                {genError && <Button size="sm" onClick={generate}>Try again</Button>}
                <Button variant={check?.ok && !pending?.changes.length ? undefined : 'primary'} loading={busy === 'generate'} disabled={!view.can.ok || !!busy} onClick={generate}>{busy === 'generate' ? 'Writing' : iv.generatedAt ? 'Write it again' : 'Write the workflow'}</Button>
              </span>
            </div>
            {genError && <Notice tone="bad">{genError}</Notice>}
            {pending?.generatedBefore && (
              pending.changes.length || pending.files.length ? (
                <div className="col" style={{ gap: 'var(--s1)' }}>
                  <ChangeList changes={pending.changes} summary={`${plural(pending.changes.length, 'change')} since it was written`} />
                  {pending.files.length > 0 && <p className="small muted">This would write {pending.files.filter((f) => f.status !== 'kept').map((f) => f.path).join(', ') || 'nothing'}{pending.files.some((f) => f.status === 'kept') ? `, and keep your edits in ${pending.files.filter((f) => f.status === 'kept').map((f) => f.path).join(', ')}` : ''}. No other file changes.</p>}
                </div>
              ) : <p className="small muted">Nothing changed since it was written.</p>
            )}
            {pending?.rebuild.length ? <Notice tone="warn">{pending.rebuild.map((b) => b.label).join(', ')} {pending.rebuild.length > 1 ? 'are' : 'is'} already built, and these changes alter what goes in or out. You are asked first, and build {pending.rebuild.length > 1 ? 'them' : 'it'} again after.</Notice> : null}
            {view.stale?.length ? <Notice tone="warn">Build {view.stale.map(labelOf).join(', ')} again: what goes in or out changed after the code was accepted.</Notice> : null}
            {gen?.report && (
              <p className="small muted">Wrote {gen.report.written.length} files to <code>{gen.report.dir}</code>{gen.report.kept.length ? `. Kept your edits in: ${gen.report.kept.join(', ')}` : ''}.</p>
            )}
            {check && (
              check.ok ? (
                <Notice tone="good" action={<LinkButton size="sm" href={`#/clients/${iv.client}?tab=code`}>{check.needsCode.length ? `Build the ${check.needsCode.length > 1 ? 'steps' : 'step'}` : 'See the code'}</LinkButton>}>The workflow is checked and fits together.{check.needsCode.length ? ` ${plural(check.needsCode.length, 'step needs', 'steps need')} code: ${check.needsCode.map((n: any) => n.label ?? n.nodeId).join(', ')}.` : ''}</Notice>
              ) : (
                <div className="col">
                  <Notice tone="bad">The check found {plural(check.errors.length, 'problem')}.</Notice>
                  <ul style={{ margin: 0, paddingLeft: 'var(--s4)' }}>
                    {check.errors.map((e: any, i: number) => (
                      <li key={i}>{e.text}{e.hint && <span className="muted"> {e.hint}</span>}</li>
                    ))}
                  </ul>
                  <div className="row"><Button loading={busy === 'fix'} disabled={!!busy || !provider} onClick={fix}>{busy === 'fix' ? 'Asking' : 'Ask AI to fix this'}</Button></div>
                </div>
              )
            )}
          </section>
        </div>
      </div>
    </>
  )
}
