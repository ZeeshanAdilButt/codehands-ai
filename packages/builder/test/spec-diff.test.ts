import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import {
  ProcessSpecSchema, applyPatch, applyReply, buildDeltaPrompt, buildTurnPrompt, builtBoxesHit, catalogOf, diffSpecs, generateClientFiles, holdLocked, lockedBoxes,
  newInterview, parseReply, planWrite, setLock, takeTurn, writeClientFiles, type InterviewState, type ProcessSpec,
} from '../src/index.ts'

/** The spec a real Ask AI interview wrote (supplier invoices): 9 boxes, a review with two exits, test cases. */
const here = fileURLToPath(new URL('.', import.meta.url))
const spec = ProcessSpecSchema.parse(JSON.parse(readFileSync(join(here, 'fixtures', 'invoice-review-exits.spec.json'), 'utf8')))
const catalog = catalogOf(createRegistry())
const at = new Date('2026-01-01T00:00:00Z')
const withSpec = (s: ProcessSpec = spec, extra: Partial<InterviewState> = {}): InterviewState => ({ ...newInterview({ id: 'i1', client: 'Acme', spec: s, now: () => at }), ...extra })
const reply = (spec_patch: object) => parseReply(JSON.stringify({ say: 'Done.', spec_patch }))

describe('spec diff', () => {
  it('the same spec, or the same spec with keys in another order, has no changes', () => {
    expect(diffSpecs(spec, spec)).toEqual([])
    const reversed = (v: any): any => (Array.isArray(v) ? v.map(reversed) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v)
    expect(JSON.stringify(reversed(spec))).not.toBe(JSON.stringify(spec))
    expect(diffSpecs(spec, reversed(spec))).toEqual([])
  })

  it('names each changed box by its label and lists the fields that changed', () => {
    const after = applyPatch(spec, { steps: [{ id: 'post_bill', label: 'Pay the supplier', config: { connection: 'accounting', when: 'friday' } }] })
    expect(diffSpecs(spec, after)).toEqual([
      { area: 'box', change: 'changed', id: 'post_bill', fields: ['config', 'label'], text: 'Changed the box "Pay the supplier" (post_bill): config, label' },
    ])
  })

  it('a patch of one setting keeps the others, null takes one away, and another component starts clean', () => {
    const configOf = (s: typeof spec, id: string) => s.steps.find((x) => x.id === id)!.config
    const one = applyPatch(spec, { steps: [{ id: 'read_invoice', config: { model: 'm-1', tries: 3 } }] })
    const two = applyPatch(one, { steps: [{ id: 'read_invoice', config: { tries: 2 } }] })
    expect(configOf(two, 'read_invoice')).toEqual({ ...configOf(one, 'read_invoice'), tries: 2 })
    expect(configOf(two, 'read_invoice')).toMatchObject({ model: 'm-1' })
    expect(configOf(applyPatch(two, { steps: [{ id: 'read_invoice', config: {} }] }), 'read_invoice')).toEqual(configOf(two, 'read_invoice'))
    const gone = configOf(applyPatch(two, { steps: [{ id: 'read_invoice', config: { tries: null } }] }), 'read_invoice')!
    expect(gone).toMatchObject({ model: 'm-1' })
    expect('tries' in gone).toBe(false)
    expect(configOf(applyPatch(two, { steps: [{ id: 'read_invoice', use: 'actions/send-email', config: { connection: 'mail' } }] }), 'read_invoice')).toEqual({ connection: 'mail' })
  })

  it('lists added and removed boxes, arrows and test cases', () => {
    const after = applyPatch(spec, {
      steps: [{ id: 'tell_duplicate', remove: true }, { id: 'notify', label: 'Tell the supplier', kind: 'action', use: 'actions/send-email' }],
      tests: [{ name: 'a new case', input: { subject: 'x' } }],
    })
    const d = diffSpecs(spec, after)
    expect(d.filter((c) => c.area === 'box').map((c) => `${c.change} ${c.id}`)).toEqual(['added notify', 'removed tell_duplicate'])
    // the arrows into the removed box go with it
    expect(d.filter((c) => c.area === 'arrow').every((c) => c.change === 'removed' && c.id.endsWith('-> tell_duplicate'))).toBe(true)
    expect(d.filter((c) => c.area === 'arrow').length).toBeGreaterThan(0)
    expect(d.find((c) => c.area === 'test')).toMatchObject({ change: 'added', id: 'a new case', text: 'Added the test case "a new case"' })
  })

  it('a contract change to a built box is flagged; a label change is not', () => {
    const relabel = diffSpecs(spec, applyPatch(spec, { steps: [{ id: 'read_invoice', label: 'Read it' }] }))
    expect(builtBoxesHit(relabel, ['read_invoice'])).toEqual([])
    const reshape = diffSpecs(spec, applyPatch(spec, { steps: [{ id: 'read_invoice', outputFields: [{ name: 'total', type: 'number' }] }] }))
    expect(builtBoxesHit(reshape, ['read_invoice'])).toEqual(['read_invoice'])
    expect(builtBoxesHit(reshape, ['match_po'])).toEqual([])
  })
})

describe('locked boxes', () => {
  it('a change to a locked box is dropped and named; other changes go through', () => {
    const { patch, held } = holdLocked(spec, { steps: [{ id: 'post_bill', label: 'Pay' }, { id: 'match_po', label: 'Match it' }] }, ['post_bill'])
    expect(held).toEqual(['post_bill'])
    const after = applyPatch(spec, patch)
    expect(after.steps.find((s) => s.id === 'post_bill')!.label).toBe(spec.steps.find((s) => s.id === 'post_bill')!.label)
    expect(after.steps.find((s) => s.id === 'match_po')!.label).toBe('Match it')
  })

  it('a locked box cannot be removed, and keeps its arrows when the model rewrites the list', () => {
    const into = spec.edges.filter((e) => e.to === 'post_bill' || e.from === 'post_bill')
    expect(into.length).toBeGreaterThan(0)
    const edges = spec.edges.filter((e) => !into.includes(e)).map((e) => `${e.from}${e.port ? '.' + e.port : ''} -> ${e.to}`)
    const { patch, held } = holdLocked(spec, { steps: [{ id: 'post_bill', remove: true }], edges }, ['post_bill'])
    expect(held).toEqual(['post_bill'])
    const after = applyPatch(spec, patch)
    expect(after.steps.some((s) => s.id === 'post_bill')).toBe(true)
    expect(diffSpecs(spec, after)).toEqual([])
  })

  it('sending a locked box unchanged is not a change and holds nothing', () => {
    const same = spec.steps.find((s) => s.id === 'post_bill')!
    expect(holdLocked(spec, { steps: [{ ...same }] }, ['post_bill']).held).toEqual([])
  })

  it('a turn records what it changed and what it held on the builder message', () => {
    const s = setLock(withSpec(), 'post_bill', true)
    const next = applyReply(s, reply({ steps: [{ id: 'post_bill', label: 'Pay' }, { id: 'match_po', label: 'Match it' }] }), at)
    const msg = next.messages.at(-1)!
    expect(msg.held).toEqual(['post_bill'])
    expect(msg.changes).toEqual([{ area: 'box', change: 'changed', id: 'match_po', fields: ['label'], text: 'Changed the box "Match it" (match_po): label' }])
    // a turn that changes nothing carries no list
    expect(applyReply(next, reply({}), at).messages.at(-1)!.changes).toBeUndefined()
  })

  it('built boxes are locked until the owner unlocks one; the owner can lock any box', () => {
    let s = withSpec()
    expect(lockedBoxes(s, ['read_invoice', 'gone_box'])).toEqual(['read_invoice'])
    s = setLock(s, 'read_invoice', false)
    expect(lockedBoxes(s, ['read_invoice'])).toEqual([])
    s = setLock(s, 'match_po', true)
    expect(lockedBoxes(s, ['read_invoice'])).toEqual(['match_po'])
    expect(() => setLock(s, 'nope', true)).toThrow(/no box called nope/)
  })

  it('the model is told which boxes are locked, in the full prompt and in a continued session', () => {
    const s = setLock(withSpec(), 'match_po', true)
    expect(buildTurnPrompt(s, catalog, undefined, [], undefined, lockedBoxes(s, ['read_invoice'])).prompt).toMatch(/LOCKED BOXES[^\n]*: match_po, read_invoice/)
    expect(buildDeltaPrompt(s, undefined, false, ['match_po'])).toMatch(/LOCKED BOXES[^\n]*: match_po/)
    expect(buildTurnPrompt(withSpec(), catalog).prompt).not.toMatch(/LOCKED BOXES/)
  })

  it('takeTurn locks the built boxes it is given', async () => {
    const provider = new ScriptedProvider([{ say: 'ok', spec_patch: { steps: [{ id: 'read_invoice', label: 'Changed' }] } }])
    const next = await takeTurn(withSpec(), { text: 'rename it' }, { provider, catalog, now: () => at, built: ['read_invoice'] })
    expect(next.spec.steps.find((s) => s.id === 'read_invoice')!.label).toBe(spec.steps.find((s) => s.id === 'read_invoice')!.label)
    expect(next.messages.at(-1)!.held).toEqual(['read_invoice'])
  })
})

describe('write preview', () => {
  let dir: string
  afterEach(() => dir && rmSync(dir, { recursive: true, force: true }))

  it('says which files Generate would write, keep or leave, the same way writeClientFiles then does', () => {
    dir = mkdtempSync(join(tmpdir(), 'plan-'))
    const first = generateClientFiles(spec, catalog).files
    expect(planWrite(join(dir, 'acme'), first).every((f) => f.status === 'new')).toBe(true)
    writeClientFiles(dir, 'acme', first)
    expect(planWrite(join(dir, 'acme'), first).every((f) => f.status === 'same')).toBe(true)
    writeFileSync(join(dir, 'acme', 'connections.yaml'), 'my own\n')
    const changed = generateClientFiles(applyPatch(spec, { steps: [{ id: 'post_bill', label: 'Pay the supplier' }] }), catalog).files
    const plan = planWrite(join(dir, 'acme'), changed).filter((f) => f.status !== 'same')
    // post_bill needs code, so its label is also in its contract, README and cases; the edited connections.yaml is kept
    const touched = ['workflow.yaml', 'components/actions/post-bill/contract.ts', 'components/actions/post-bill/README.md', 'components/actions/post-bill/tests/cases.yaml', 'README.md', 'spec.json']
    expect(plan).toEqual(changed.map((f) => f.path).filter((p) => touched.includes(p) || p === 'connections.yaml').map((path) => ({ path, status: path === 'connections.yaml' ? 'kept' : 'changed' })))
    const r = writeClientFiles(dir, 'acme', changed)
    expect(r.written.sort()).toEqual([...touched].sort())
    expect(r.kept).toEqual(['connections.yaml'])
    expect(planWrite(join(dir, 'acme'), [{ path: 'connections.yaml', content: 'other\n' }])).toEqual([{ path: 'connections.yaml', status: 'kept' }])
  })
})
