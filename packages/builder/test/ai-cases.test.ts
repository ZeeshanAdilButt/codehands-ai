import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import { ScriptedProvider, type ChatRequest, type ChatResult } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import * as core from '@ap/core'
import * as components from '@ap/components'
import * as ports from '@ap/ports'
import * as zod from 'zod'
import { BuildManager, catalogOf, esbuildImporter, generateClientFiles, generateFolder, markStale, newInterview, planWrite, readFrozen, rebuildCheck, registerHostModules, setComponentImporter, takeTurn, writeClientFiles, writeRebuildRecord, type InterviewState } from '../src/index.ts'
import { COMPONENT_TS, SCRIPT_REPLIES } from './fixture.ts'

/** Before code is written the provider is asked for more test cases per box. They are added, marked, and must pass. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const catalog = catalogOf(createRegistry())
const BOX = 'components/code/summarise-order'
const code = (content: string) => ({ files: [{ path: `${BOX}/component.ts`, content }], notes: 'x' })
const GOOD = code(COMPONENT_TS)
/** Right for orders with a PO number, wrong without one: only an added edge case sees it. */
const WRONG = code(COMPONENT_TS.replace("'no PO'", "'none'"))

const NORMAL = { name: 'one line', kind: 'normal', input: { order: { poNumber: 'PO-1', total: 5, lines: [{}] } }, expect: { summary: 'PO-1: 1 line(s), total 5' } }
const EDGE = { name: 'no lines and no PO number', kind: 'edge', input: { order: { total: 0, lines: [] } }, expect: { summary: 'no PO: 0 line(s), total 0' } }
const BAD = { name: 'total is a word', kind: 'bad input', input: { order: { total: 'ten', lines: [] } }, refused: true }
const CASES = { cases: [NORMAL, EDGE, BAD] }

const OWNER = `# my own notes, keep them
box: summary
cases:
  - name: two lines
    # the usual order
    input: { order: { poNumber: "PO-7", total: 9, lines: [1, 2] } }
    expect: { summary: "PO-7: 2 line(s), total 9" }
`

let state: InterviewState
let scratch: string

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'ai-'))
  const c = { provider: new ScriptedProvider(SCRIPT_REPLIES), catalog, now: () => new Date('2026-01-01T00:00:00Z') }
  state = newInterview({ id: 'i1', client: 'Demo Shop' })
  for (const text of ['Orders come by email.', 'ERP, and these rules.', 'Stop and retry.']) state = await takeTurn(state, { text }, c)
}, 30000)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

/** `cases: null` leaves the cases file as Generate wrote it. */
const setup = (cases: string | null = OWNER) => {
  const root = mkdtempSync(join(scratch, 's-'))
  const clientsDir = join(root, 'clients')
  writeClientFiles(clientsDir, 'Demo Shop', generateClientFiles(state.spec, catalog).files)
  const folder = join(clientsDir, 'demo-shop')
  const client = (p: string) => join(folder, p)
  const casesFile = client(`${BOX}/tests/cases.yaml`)
  if (cases !== null) writeFileSync(casesFile, cases)
  const mgr = new BuildManager({ repoRoot, clientsDir, dataDir: join(root, 'data'), registry: createRegistry(), catalog, librarySrc: join(repoRoot, 'packages', 'components', 'src') })
  const build = async (provider: ScriptedProvider, o?: { repairs?: number }) => {
    const rec = mgr.start('Demo Shop', 'all', provider, o)
    await mgr.idle()
    return mgr.get(rec.id)!
  }
  const boxCases = (dir = folder) => parseYaml(readFileSync(join(dir, BOX, 'tests', 'cases.yaml'), 'utf8')).cases as any[]
  return { mgr, folder, client, casesFile, build, boxCases }
}
const failed = (lines: { name: string; status: string }[]) => lines.filter((c) => c.status === 'fail').map((c) => c.name)

describe('extra test cases asked for before the code is written', () => {
  it('asks per box from the contract and rules, adds marked cases, keeps the owner cases, and freezes them with the code', async () => {
    const { mgr, folder, casesFile, build, boxCases } = setup()
    const provider = new ScriptedProvider([CASES, GOOD])
    const done = await build(provider)

    expect(provider.caseCalls).toHaveLength(1)
    const asked = provider.caseCalls[0].prompt
    expect(asked).toContain('export const input = z.object')
    expect(asked).toContain('Writes one line: PO number, number of lines and total.')
    expect(asked).toContain('two lines')
    // the code is written after, and is told what it must pass
    expect(provider.calls[0].prompt).toContain('no lines and no PO number')

    expect(done.status).toBe('review')
    expect(failed(done.checks)).toEqual([])
    expect(done.checks.filter((c) => c.testCase).map((c) => [c.name, c.testCase, c.status])).toEqual([
      ['Summarise the order: two lines', 'own', 'pass'],
      ['Summarise the order: one line', 'ai', 'pass'],
      ['Summarise the order: no lines and no PO number', 'ai', 'pass'],
      ['Summarise the order: total is a word', 'ai', 'pass'],
    ])
    expect(done.extraCases).toMatchObject([{ box: 'Summarise the order', added: 3, problems: [] }])
    // nothing reaches the client folder before Accept
    expect(readFileSync(casesFile, 'utf8')).toBe(OWNER)
    expect(done.changes.map((c) => c.path)).toEqual([`${BOX}/component.ts`, `${BOX}/tests/cases.yaml`])

    mgr.accept(done.id)
    const text = readFileSync(casesFile, 'utf8')
    expect(text).toContain('# my own notes, keep them')
    expect(text).toContain('# the usual order')
    expect(boxCases()[0]).toEqual(parseYaml(OWNER).cases[0])
    expect(boxCases().slice(1).map((c) => [c.name, c.writtenBy, c.kind])).toEqual([['one line', 'AI', 'normal'], ['no lines and no PO number', 'AI', 'edge'], ['total is a word', 'AI', 'bad input']])
    expect(Object.keys(readFrozen(folder).components['code/summarise-order'].files)).toContain(`${BOX}/tests/cases.yaml`)

    // accepted code is frozen: a new build of the box keeps its cases and does not ask for more
    rmSync(join(folder, BOX, 'component.ts'))
    const again = new ScriptedProvider([CASES, GOOD])
    const second = await build(again)
    expect(again.caseCalls).toHaveLength(0)
    expect(second.extraCases![0].problems.join(' ')).toContain('frozen')
    expect(second.changes.map((c) => c.path)).toEqual([`${BOX}/component.ts`])
    mgr.reject(second.id)

    // unless its contract changed: then the earlier AI cases go, new ones are asked for, and the owner's stay
    markStale(folder, ['code/summarise-order'])
    const fresh = new ScriptedProvider([{ cases: [{ ...EDGE, name: 'nothing ordered' }] }, GOOD])
    const third = await build(fresh)
    expect(boxCases(third.sandbox!).map((c) => c.name)).toEqual(['two lines', 'nothing ordered'])
    mgr.reject(third.id)
  }, 300000)

  it('does not accept over a file that changed in the client folder after the build started, with or without a reason', async () => {
    const { mgr, client, casesFile, build, boxCases } = setup()
    const done = await build(new ScriptedProvider([CASES, GOOD]))
    const component = client(`${BOX}/component.ts`)
    const added = OWNER + '  - name: OWNER ADDED DURING REVIEW\n    input: { order: { total: 3, lines: [] } }\n    expect: { summary: "no PO: 0 line(s), total 3" }\n'
    writeFileSync(casesFile, added)

    for (const o of [{}, { reason: 'I know' }]) expect(() => mgr.accept(done.id, o)).toThrow(/changed in the client folder.*tests\/cases\.yaml/)
    expect(readFileSync(casesFile, 'utf8')).toBe(added)
    expect(existsSync(component)).toBe(false)
    expect(mgr.get(done.id)).toMatchObject({ status: 'review', sandbox: done.sandbox })

    // a file that was not there before counts too
    writeFileSync(casesFile, OWNER)
    writeFileSync(component, '// written by hand\n')
    expect(() => mgr.accept(done.id)).toThrow(/changed in the client folder.*component\.ts/)
    expect(readFileSync(component, 'utf8')).toBe('// written by hand\n')

    // with the folder as it was when the build started, it is accepted
    rmSync(component)
    expect(mgr.accept(done.id).status).toBe('accepted')
    expect(boxCases()).toHaveLength(4)
  }, 300000)

  it('makes the code pass the added cases, and refuses a plain Accept while one fails', async () => {
    const repaired = setup()
    const provider = new ScriptedProvider([CASES, WRONG, GOOD])
    const done = await repaired.build(provider)
    expect(done.attempts!.map((a) => failed(a.checks))).toEqual([['Summarise the order: no lines and no PO number'], []])
    expect(provider.calls[1].prompt).toContain('no PO: 0 line(s), total 0')

    const stuck = setup()
    const rec = await stuck.build(new ScriptedProvider([CASES, WRONG]), { repairs: 0 })
    expect(() => stuck.mgr.accept(rec.id)).toThrow(/no lines and no PO number.*reason/)
  }, 300000)

  it('does not let the code writer change or drop an added case, and marks the ones it adds', async () => {
    const { build, boxCases } = setup()
    const rewritten = { box: 'summary', cases: [{ name: 'two lines', input: { order: { poNumber: 'PO-7', total: 9, lines: [1, 2] } }, expect: { summary: 'PO-7: 2 line(s), total 9' } }, { name: 'from the builder', input: { order: { total: 1, lines: [] } }, expect: 'a line' }] }
    const cheat = { files: [...WRONG.files, { path: `${BOX}/tests/cases.yaml`, content: JSON.stringify(rewritten) }], notes: 'x' }
    const provider = new ScriptedProvider([CASES, cheat, GOOD])
    const done = await build(provider)
    const first = done.attempts![0].checks
    expect(failed(first)).toEqual(['Summarise the order: kept its test cases', 'Summarise the order: no lines and no PO number'])
    expect(first.find((c) => c.name.endsWith('kept its test cases'))!.detail).toContain('put back')
    expect(failed(done.checks)).toEqual([])
    expect(boxCases(done.sandbox!).map((c) => [c.name, c.writtenBy])).toEqual([['two lines', undefined], ['one line', 'AI'], ['no lines and no PO number', 'AI'], ['total is a word', 'AI'], ['from the builder', 'AI']])

    // also when no attempt is left: what Accept anyway would copy still has every case as it was
    const last = setup()
    const rec = await last.build(new ScriptedProvider([CASES, cheat]), { repairs: 0 })
    expect(boxCases(rec.sandbox!).map((c) => c.name)).toEqual(['two lines', 'one line', 'no lines and no PO number', 'total is a word', 'from the builder'])
  }, 300000)

  it('leaves out cases it cannot use and says so, without stopping the build', async () => {
    const { build, boxCases } = setup()
    const done = await build(new ScriptedProvider([{ cases: [
      NORMAL,
      { name: 'wrong shape', kind: 'normal', input: { nope: 1 }, expect: { summary: 'x' } },
      { name: 'made up field', kind: 'edge', input: { order: { total: 1, lines: [] } }, expect: { colour: 'red' } },
      { name: 'nothing expected', kind: 'edge', input: { order: { total: 2, lines: [] } }, expect: {} },
      { name: 'placeholder', kind: 'edge', input: { order: { poNumber: '<string>', total: 2, lines: [] } }, expect: { summary: 'x' } },
      { ...NORMAL, name: 'the same again' },
      'nonsense',
    ] }, GOOD]))
    expect(boxCases(done.sandbox!).map((c) => c.name)).toEqual(['two lines', 'one line'])
    const problems = done.extraCases![0].problems.join('\n')
    for (const name of ['wrong shape', 'made up field', 'nothing expected', 'placeholder', 'the same again']) expect(problems).toContain(`"${name}"`)
    expect(problems).toContain('No edge case was added.')
    expect(problems).toContain('No bad input case was added.')
    expect(failed(done.checks)).toEqual([])
  }, 180000)

  it('builds anyway when the provider cannot give cases, and leaves an unreadable cases file alone', async () => {
    class Broken extends ScriptedProvider {
      override async chat(_req: ChatRequest): Promise<ChatResult> {
        throw new Error('model unreachable')
      }
    }
    const down = setup()
    const done = await down.build(new Broken([GOOD]))
    expect(done.status).toBe('review')
    expect(done.extraCases![0]).toMatchObject({ added: 0 })
    expect(done.extraCases![0].problems[0]).toContain('model unreachable')
    expect(done.changes.map((c) => c.path)).toEqual([`${BOX}/component.ts`])

    const torn = setup('cases: [unclosed\n')
    const provider = new ScriptedProvider([CASES, GOOD])
    const rec = await torn.build(provider, { repairs: 0 })
    expect(provider.caseCalls).toHaveLength(0)
    expect(rec.extraCases![0].problems[0]).toContain('could not be read')
    expect(readFileSync(join(rec.sandbox!, BOX, 'tests', 'cases.yaml'), 'utf8')).toBe('cases: [unclosed\n')
    expect(existsSync(torn.casesFile)).toBe(true)
  }, 300000)

  it('drops the earlier AI cases of a box whose contract changed also when no new ones come', async () => {
    class Down extends ScriptedProvider {
      override async chat(_req: ChatRequest): Promise<ChatResult> {
        throw new Error('model unreachable')
      }
    }
    for (const provider of [new Down([GOOD]), new ScriptedProvider([{ cases: [] }, GOOD])]) {
      const { mgr, folder, build, boxCases } = setup()
      mgr.accept((await build(new ScriptedProvider([CASES, GOOD]))).id)
      rmSync(join(folder, BOX, 'component.ts'))
      markStale(folder, ['code/summarise-order'])
      const done = await build(provider)
      expect(boxCases(done.sandbox!).map((c) => c.name)).toEqual(['two lines'])
      mgr.reject(done.id)
    }
  }, 300000)

  it('reads the contract with the loader of the console too, and asks for nothing when it cannot be read', async () => {
    registerHostModules({ zod, '@ap/core': core, '@ap/components': components, '@ap/ports': ports })
    setComponentImporter(esbuildImporter({ cacheDir: join(scratch, 'loaded') }))
    try {
      const { build } = setup()
      const misfit = { name: 'wrong shape', kind: 'normal', input: { nope: 1 }, expect: { summary: 'x' } }
      const done = await build(new ScriptedProvider([{ cases: [NORMAL, misfit] }, GOOD]))
      expect(done.extraCases![0].added).toBe(1)
      expect(done.extraCases![0].problems.join(' ')).toContain('"wrong shape" was left out: its input does not fit the contract')
    } finally {
      setComponentImporter(undefined)
    }

    const broken = setup()
    writeFileSync(broken.client(`${BOX}/contract.ts`), 'export const input = (\n')
    const provider = new ScriptedProvider([CASES, GOOD])
    const rec = await broken.build(provider, { repairs: 0 })
    expect(provider.caseCalls).toHaveLength(0)
    expect(rec.extraCases![0]).toMatchObject({ added: 0, asked: false })
    expect(rec.extraCases![0].problems[0]).toContain('contract.ts could not be loaded')
  }, 300000)

  it('does not make Generate or the rebuild check take the added cases for a hand edit', async () => {
    const { mgr, folder, casesFile, build, boxCases } = setup(null)
    writeRebuildRecord(folder, generateFolder(state.spec, catalog, { notes: [] }).record)
    mgr.accept((await build(new ScriptedProvider([CASES, GOOD]))).id)
    const rel = `${BOX}/tests/cases.yaml`
    const statusOf = (spec: typeof state.spec) => planWrite(folder, generateClientFiles(spec, catalog).files).find((f) => f.path === rel)!.status

    // the same interview gives the same file: it is left alone, with its added cases
    expect(statusOf(state.spec)).toBe('same')
    const before = readFileSync(casesFile, 'utf8')
    expect(writeClientFiles(join(folder, '..'), 'Demo Shop', generateClientFiles(state.spec, catalog).files).kept).not.toContain(rel)
    expect(readFileSync(casesFile, 'utf8')).toBe(before)
    expect(rebuildCheck(folder, catalog, () => undefined).editedByHand).not.toContain(rel)

    // a new test from the interview is written as before (the console asks first, since the code is frozen)
    const more = { ...state.spec, tests: [...state.spec.tests, { name: 'from the interview', step: 'summary', input: { order: { total: 3, lines: [] } }, expect: 'a line' }] }
    expect(statusOf(more)).toBe('changed')
    writeClientFiles(join(folder, '..'), 'Demo Shop', generateClientFiles(more, catalog).files)
    expect(boxCases().map((c) => c.name)).toEqual(['from the interview'])

    // a file the owner did edit is still kept
    writeFileSync(casesFile, readFileSync(casesFile, 'utf8') + '# mine\n')
    expect(statusOf(state.spec)).toBe('kept')
  }, 180000)

  it('counts what asking for the cases used in the total of the build', async () => {
    const { build } = setup()
    const done = await build(new ScriptedProvider([
      { ...CASES, usage: { tokensIn: 10, tokensOut: 1, costUsd: 0.25 } },
      { ...GOOD, usage: { tokensIn: 100, tokensOut: 20, costUsd: 0.5 } },
    ]))
    expect(done.usage).toEqual({ tokensIn: 110, tokensOut: 21, costUsd: 0.75 })
  }, 180000)
})
