import { describe, expect, it } from 'vitest'
import { ScriptedProvider, SessionLostError } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import {
  applyPatch, applyReply, buildDeltaPrompt, buildTurnPrompt, canGenerate, catalogOf, emptySpec, explainError, newInterview, parseReply, recordOwnerInput, takeTurn,
  type InterviewState,
} from '../src/index.ts'
import { SCRIPT_REPLIES } from './fixture.ts'

const catalog = catalogOf(createRegistry())
const fresh = () => newInterview({ id: 'i1', client: 'Demo', now: () => new Date('2026-01-01T00:00:00Z') })
const ctx = (replies: (string | object)[]) => ({ provider: new ScriptedProvider(replies), catalog, now: () => new Date('2026-01-01T00:00:00Z') })

describe('spec patches', () => {
  it('upserts by key, removes, and drops edges to removed boxes', () => {
    let s = applyPatch(emptySpec(), { steps: [{ id: 'a', label: 'A', kind: 'code' }, { id: 'b', label: 'B', kind: 'code' }], edges: ['a -> b'] })
    expect(s.edges).toEqual([{ from: 'a', to: 'b' }])
    s = applyPatch(s, { steps: [{ id: 'a', label: 'A renamed' }] })
    expect(s.steps[0]).toMatchObject({ id: 'a', label: 'A renamed', kind: 'code' })
    s = applyPatch(s, { steps: [{ id: 'b', remove: true }] })
    expect(s.steps.map((x) => x.id)).toEqual(['a'])
    expect(s.edges).toEqual([])
  })
  it('rejects a patch with a bad id or edge, in words', () => {
    expect(() => applyPatch(emptySpec(), { steps: [{ id: 'Bad Id', label: 'x', kind: 'code' }] })).toThrow()
    expect(() => applyPatch(emptySpec(), { edges: ['no arrow here'] })).toThrow(/bad edge/)
  })
})

describe('the interview state machine', () => {
  it('starts at describe with every topic missing', () => {
    const s = fresh()
    expect(s.phase).toBe('describe')
    expect(Object.values(s.topics).every((t) => t.status === 'missing')).toBe(true)
    expect(canGenerate(s).ok).toBe(false)
  })

  it('records the owner message, then applies the reply: spec, checklist, questions', async () => {
    const s = await takeTurn(fresh(), { text: 'Orders come by email and we create them in the ERP.' }, ctx(SCRIPT_REPLIES))
    expect(s.phase).toBe('asking')
    expect(s.turn).toBe(1)
    expect(s.messages.map((m) => m.role)).toEqual(['owner', 'builder'])
    expect(s.spec.steps).toHaveLength(1)
    expect(s.topics.trigger.status).toBe('known')
    expect(s.topics.inputs.status).toBe('partial')
    expect(s.questions.map((q) => q.topic)).toEqual(['systems', 'decisions'])
    expect(s.messages[1].questionIds).toEqual(['q1', 'q2'])
  })

  it('never asks the same question twice, caps questions per turn, and skips questions on known topics', () => {
    let s = fresh()
    s = applyReply(s, parseReply(JSON.stringify({ say: 'x', spec_patch: { trigger: { kind: 'email' } }, checklist: { trigger: { status: 'known' } }, questions: [{ topic: 'decisions', text: 'What is safe?' }, { topic: 'trigger', text: 'What starts it?' }] })))
    expect(s.questions.map((q) => q.text)).toEqual(['What is safe?'])
    s = applyReply(s, parseReply(JSON.stringify({ say: 'y', questions: [{ topic: 'decisions', text: 'what is safe' }, { topic: 'systems', text: 'Question A here?' }, { topic: 'systems', text: 'Question B here?' }, { topic: 'systems', text: 'Question C here?' }, { topic: 'systems', text: 'Question D here?' }] })))
    expect(s.questions.map((q) => q.text)).toEqual(['What is safe?', 'Question A here?', 'Question B here?', 'Question C here?'])
  })

  it('does not believe "known" without evidence or a note, and "skipped" only after a skip', () => {
    let s = fresh()
    s = applyReply(s, parseReply(JSON.stringify({ checklist: { decisions: { status: 'known' }, review: { status: 'known', note: 'no person needed, owner confirmed' }, systems: { status: 'skipped' } } })))
    expect(s.topics.decisions.status).toBe('partial')
    expect(s.topics.review.status).toBe('known')
    expect(s.topics.systems.status).toBe('partial')
  })

  it('a skipped question stays skipped and is never offered again', async () => {
    let s = await takeTurn(fresh(), { text: 'hello' }, ctx(SCRIPT_REPLIES))
    s = recordOwnerInput(s, { answers: [{ questionId: 'q1', skipped: true }, { questionId: 'q2', text: 'Under 10000 and all products known' }] })
    expect(s.questions.map((q) => q.status)).toEqual(['skipped', 'answered'])
    expect(s.messages.at(-1)!.text).toContain('Under 10000')
    const { prompt } = buildTurnPrompt(s, catalog)
    expect(prompt).toContain('SKIPPED by the owner')
    expect(prompt).toContain('Under 10000')
  })

  it('reports required topics that are only partly known, apart from missing ones', () => {
    const s = applyReply(fresh(), parseReply(JSON.stringify({ checklist: { decisions: { status: 'partial' }, review: { status: 'known', note: 'no person needed' }, volumes: { status: 'partial' } } })))
    const can = canGenerate(s)
    // volumes is optional, so it is not reported
    expect(can.partial).toEqual(['Decisions and their criteria'])
    expect(can.gaps).toContain('What starts it')
    expect(can.gaps).not.toContain('Decisions and their criteria')
  })

  it('a typed message closes only the questions the reply lists', async () => {
    let s = await takeTurn(fresh(), { text: 'hello' }, ctx(SCRIPT_REPLIES))
    s = recordOwnerInput(s, { text: 'We use Odoo.' })
    expect(s.questions.map((q) => q.status)).toEqual(['open', 'open'])
    const { prompt } = buildTurnPrompt(s, catalog)
    expect(prompt).toContain('q1 [systems]')
    expect(buildDeltaPrompt(s, undefined, false)).toContain('q2 [decisions]')
    s = applyReply(s, parseReply(JSON.stringify({ answered: ['q1'], ready: true })))
    expect(s.questions.map((q) => q.status)).toEqual(['answered', 'open'])
    expect(s.phase).toBe('asking')
  })

  it('refuses an empty answer', () => {
    expect(() => recordOwnerInput(fresh(), { text: '  ' })).toThrow(/Write an answer/)
  })

  it('walks the whole scripted interview to review, ready to generate', async () => {
    const c = ctx(SCRIPT_REPLIES)
    let s: InterviewState = fresh()
    s = await takeTurn(s, { text: 'We get orders by email.' }, c)
    s = await takeTurn(s, { answers: [{ questionId: 'q1', text: 'An ERP; read, and write orders' }, { questionId: 'q2', text: 'Safe if all products are known and the total is under 10000' }] }, c)
    expect(s.phase).toBe('asking')
    s = await takeTurn(s, { answers: [{ questionId: 'q3', text: 'Stop and retry later' }] }, c)
    expect(s.phase).toBe('review')
    expect(canGenerate(s)).toMatchObject({ ok: true, gaps: [] })
    expect(s.spec.steps.map((x) => x.id)).toContain('summary')
    expect(Object.values(s.topics).filter((t) => t.status === 'known')).toHaveLength(9)
  })

  it('asks the provider again, with the reason, when a reply cannot be used', async () => {
    const p = new ScriptedProvider(['this is not json', JSON.stringify({ say: 'ok', checklist: {}, questions: [] })])
    const s = await takeTurn(fresh(), { text: 'hi' }, { provider: p, catalog })
    expect(s.turn).toBe(1)
    expect(p.calls[1].prompt).toContain('could not be used')
  })

  it('keeps the owner message and says so when the provider keeps failing', async () => {
    const p = new ScriptedProvider(['nope'])
    await expect(takeTurn(fresh(), { text: 'hi' }, { provider: p, catalog })).rejects.toMatchObject({ message: expect.stringContaining('Your message is saved'), state: { messages: [{ role: 'owner' }] } })
  })

  it('explains validation problems in plain words', () => {
    try {
      parseReply(JSON.stringify({ questions: [{ topic: 'weather', text: 'Is it raining?' }] }))
    } catch (e) {
      expect(explainError(e)).toContain('questions.0.topic')
    }
  })
})

describe('sessions: later turns send only what changed', () => {
  const reply = (say: string) => JSON.stringify({ say, spec_patch: { trigger: { kind: 'email' } }, checklist: { trigger: { status: 'known' } }, questions: [{ topic: 'systems', text: `Which system holds the data? (${say})` }] })
  /** A stand-in CLI that keeps a session: it records what each call received. */
  const sessionProvider = (script: (call: number, req: any) => string | Error) => {
    const calls: any[] = []
    const provider: any = {
      id: 'claude-cli', label: 'Claude Code CLI', sessions: true,
      check: async () => ({}),
      build: async () => ({}),
      chat: async (req: any) => {
        calls.push(req)
        const r = script(calls.length, req)
        if (r instanceof Error) throw r
        req.onProgress?.('working')
        return { text: r, provider: 'claude-cli', ms: 1000 + calls.length, sessionId: req.session?.id ?? 'sess-1', resumed: !!req.session?.id }
      },
    }
    return { provider, calls }
  }
  it('sends everything once, then only the new message, and remembers the session', async () => {
    const { provider, calls } = sessionProvider((n) => reply(`r${n}`))
    const progress: string[] = []
    const c = { provider, catalog, sessionDir: '/tmp/iv', onProgress: (t: string) => progress.push(t), now: () => new Date('2026-01-01T00:00:00Z') }
    let s = await takeTurn(fresh(), { text: 'Orders arrive by email.' }, c)
    expect(s.session).toMatchObject({ provider: 'claude-cli', id: 'sess-1', turns: 1 })
    expect(s.lastTurn).toMatchObject({ mode: 'new session', ms: 1001 })
    expect(calls[0].system.length).toBeGreaterThan(1000)
    expect(calls[0].prompt).toContain('LIBRARY COMPONENTS')
    s = await takeTurn(s, { text: 'It is the ERP called Odoo.' }, c)
    expect(calls[1].session).toEqual({ dir: '/tmp/iv', id: 'sess-1' })
    expect(calls[1].system).toBe('')
    expect(calls[1].prompt).toContain('It is the ERP called Odoo.')
    expect(calls[1].prompt).toContain('CHECKLIST NOW')
    expect(calls[1].prompt).not.toContain('LIBRARY COMPONENTS')
    expect(calls[1].prompt).not.toContain('CURRENT SPEC')
    expect(calls[1].prompt.length).toBeLessThan(calls[0].prompt.length / 5)
    expect(s.lastTurn).toMatchObject({ mode: 'continued' })
    expect(s.session!.turns).toBe(2)
    expect(progress).toContain('working')
  })
  it('sends the spec again when it changed outside the conversation', async () => {
    const { provider, calls } = sessionProvider((n) => reply(`r${n}`))
    const c = { provider, catalog, sessionDir: '/tmp/iv' }
    let s = await takeTurn(fresh(), { text: 'Orders arrive by email.' }, c)
    s = { ...s, spec: { ...s.spec, summary: 'edited by hand' } }
    await takeTurn(s, { text: 'more' }, c)
    expect(calls[1].prompt).toContain('CURRENT SPEC (it changed since your last reply)')
  })
  it('changing models within a CLI or switching providers sends context without the prior session id', async () => {
    const { provider, calls } = sessionProvider(n => reply('turn ' + n))
    let model = 'planner'
    provider.sessionModel = () => model
    const ctx = { provider, catalog, sessionDir: '/tmp/iv' }
    let s = await takeTurn(fresh(), { text: 'Orders arrive by email.' }, ctx)
    model = 'implementer'
    s = await takeTurn(s, { text: 'Check the plan.' }, ctx)
    expect(s.session).toMatchObject({ model: 'implementer', turns: 1 })
    provider.id = 'codex-cli'
    s = await takeTurn(s, { text: 'Continue here.' }, ctx)
    for (const call of calls.slice(1)) {
      expect(call.session.id).toBeUndefined()
      expect(call.prompt).toContain('CURRENT SPEC')
      expect(call.prompt).toContain('Orders arrive by email.')
      expect(call.prompt).toContain('Which system holds the data?')
    }
    await takeTurn(s, { text: 'Review.' }, ctx)
    expect(calls[3].session.id).toBe('sess-1')
  })
  it('a lost session is replaced by a fresh one with the full context', async () => {
    const { provider, calls } = sessionProvider((n) => (n === 2 ? new SessionLostError('claude-cli', 'gone') : reply(`r${n}`)))
    const c = { provider, catalog, sessionDir: '/tmp/iv' }
    let s = await takeTurn(fresh(), { text: 'Orders arrive by email.' }, c)
    s = await takeTurn(s, { text: 'more' }, c)
    expect(calls).toHaveLength(3)
    expect(calls[2].session.id).toBeUndefined()
    expect(calls[2].prompt).toContain('LIBRARY COMPONENTS')
    expect(s.lastTurn!.mode).toBe('new session')
  })
  it('an unusable reply is corrected inside the same session with a short note', async () => {
    const { provider, calls } = sessionProvider((n) => (n === 1 ? 'not json at all' : reply('fixed')))
    const s = await takeTurn(fresh(), { text: 'Orders arrive by email.' }, { provider, catalog, sessionDir: '/tmp/iv' })
    expect(s.spec.trigger?.kind).toBe('email')
    expect(calls[1].session.id).toBe('sess-1')
    expect(calls[1].prompt).toContain('could not be used')
    expect(calls[1].prompt.length).toBeLessThan(400)
  })
  it('providers without sessions (API, scripted) still get the full prompt every time', async () => {
    const p = new ScriptedProvider([reply('a'), reply('b')])
    let s = await takeTurn(fresh(), { text: 'x' }, { provider: p, catalog, sessionDir: '/tmp/iv' })
    s = await takeTurn(s, { text: 'y' }, { provider: p, catalog, sessionDir: '/tmp/iv' })
    expect(s.session).toBeUndefined()
    expect(s.lastTurn!.mode).toBe('one-off')
    expect(p.calls[1].prompt).toContain('LIBRARY COMPONENTS')
  })
})
