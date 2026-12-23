import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ScriptedProvider } from '@ap/ai-providers'
import { createRegistry } from '@ap/components'
import { BuildManager, catalogOf, generateClientFiles, newInterview, takeTurn, writeClientFiles, type InterviewState } from '../src/index.ts'
import { COMPONENT_TS, SCRIPT_REPLIES } from './fixture.ts'

/** After failed checks the same provider gets the failing lines in the same working copy and builds again, a few times at most. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
const catalog = catalogOf(createRegistry())
const BOX = 'components/code/summarise-order'
const code = (content: string) => ({ path: `${BOX}/component.ts`, content })
const reply = (...files: { path: string; content: string }[]) => ({ files, notes: 'x' })
const GOOD = reply(code(COMPONENT_TS))
const BROKEN = reply(code(COMPONENT_TS + "export const wrong: number = 'text'\n"))
/** The component takes its summary from a second file, so a repair can change that file alone. */
const USES_WORDS = COMPONENT_TS.replace(/return \{ summary: .*\}\n/, 'return { summary: WORD }\n').replace("import { config", "import { WORD } from './words.ts'\nimport { config")
const words = (w: string) => ({ path: `${BOX}/words.ts`, content: `export const WORD = '${w}'\n` })
const CASES = 'box: summary\ncases:\n  - name: empty order\n    input: { order: { total: 5, lines: [] } }\n    expect: { summary: right }\n'

let state: InterviewState
let scratch: string

beforeAll(async () => {
  mkdirSync(join(repoRoot, '.data'), { recursive: true })
  scratch = mkdtempSync(join(repoRoot, '.data', 'rp-'))
  const c = { provider: new ScriptedProvider(SCRIPT_REPLIES), catalog, now: () => new Date('2026-01-01T00:00:00Z') }
  state = newInterview({ id: 'i1', client: 'Demo Shop' })
  for (const text of ['Orders come by email.', 'ERP, and these rules.', 'Stop and retry.']) state = await takeTurn(state, { text }, c)
}, 30000)
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const setup = (cases?: string) => {
  const root = mkdtempSync(join(scratch, 's-'))
  const clientsDir = join(root, 'clients')
  writeClientFiles(clientsDir, 'Demo Shop', generateClientFiles(state.spec, catalog).files)
  const client = (p: string) => join(clientsDir, 'demo-shop', p)
  if (cases) writeFileSync(client(`${BOX}/tests/cases.yaml`), cases)
  const mgr = new BuildManager({ repoRoot, clientsDir, dataDir: join(root, 'data'), registry: createRegistry(), catalog, librarySrc: join(repoRoot, 'packages', 'components', 'src') })
  const build = async (provider: ScriptedProvider, o?: { repairs?: number }) => {
    const rec = mgr.start('Demo Shop', 'all', provider, o)
    await mgr.idle()
    return mgr.get(rec.id)!
  }
  return { mgr, client, build }
}
const failed = (lines: { name: string; status: string }[]) => lines.filter((c) => c.status === 'fail').map((c) => c.name)

describe('repair after failed checks', () => {
  it('sends the failing lines and the current code back, and stops as soon as the checks pass', async () => {
    const { mgr, build } = setup()
    const provider = new ScriptedProvider([BROKEN, GOOD])
    const done = await build(provider)
    expect(provider.calls).toHaveLength(2)
    const again = provider.calls[1].prompt
    expect(again).toContain('Type check')
    expect(again).toContain('TS2322')
    expect(again).toContain("export const wrong: number = 'text'")
    expect(again).toContain('export const output = z.object')
    // a changed case fails the build's checks, so the provider is told before it starts
    expect(provider.calls[0].system).toContain('Do not change or remove a test case that is already there.')
    expect(done.status).toBe('review')
    expect(done.repairs).toBe(2)
    expect(done.attempts!.map((a) => [a.n, failed(a.checks)])).toEqual([[1, ['Type check']], [2, []]])
    expect(done.attempts!.every((a) => a.finishedAt && a.summary === 'x')).toBe(true)
    expect(done.checks).toEqual(done.attempts![1].checks)
    expect(mgr.accept(done.id).status).toBe('accepted')
  }, 300000)

  it('stops at the cap when the checks keep failing, and a changed tsconfig does not hide the failure', async () => {
    const { mgr, build } = setup()
    const narrow = { path: 'tsconfig.json', content: JSON.stringify({ compilerOptions: { noEmit: true, skipLibCheck: true }, files: [] }) }
    const provider = new ScriptedProvider([reply(...BROKEN.files, narrow)])
    const done = await build(provider)
    expect(provider.calls).toHaveLength(3)
    expect(done.status).toBe('review')
    expect(done.attempts!.map((a) => failed(a.checks))).toEqual([['Type check'], ['Type check'], ['Type check']])
    expect(done.attempts![2].checks.find((c) => c.name === 'Type check')!.detail).toContain('TS2322')
    expect(() => mgr.accept(done.id)).toThrow(/Type check.*reason/)
  }, 300000)

  it('allows 0 to 3 extra attempts, and 0 means no repair', async () => {
    const { mgr, build } = setup()
    for (const repairs of [-1, 1.5, 4]) expect(() => mgr.start('Demo Shop', 'all', new ScriptedProvider([GOOD]), { repairs })).toThrow(/0 to 3/)
    expect(mgr.list()).toEqual([])
    const provider = new ScriptedProvider([BROKEN])
    const done = await build(provider, { repairs: 0 })
    expect(provider.calls).toHaveLength(1)
    expect(done.attempts).toHaveLength(1)
    expect(done.status).toBe('review')
  }, 180000)

  it('stops when the provider fails during a repair, and keeps the work to review', async () => {
    const { mgr, build } = setup()
    const provider = new ScriptedProvider(({ call }) => {
      if (call) throw new Error('model unreachable')
      return BROKEN
    })
    const done = await build(provider, { repairs: 3 })
    expect(provider.calls).toHaveLength(2)
    expect(done.status).toBe('review')
    expect(done.error).toMatch(/attempt 2.*model unreachable/)
    expect(done.attempts![1].error).toBe('model unreachable')
    expect(failed(done.checks)).toEqual(['Type check'])
    expect(() => mgr.accept(done.id)).toThrow(/reason/)
  }, 180000)

  it('checks the files as they are now, not the modules an earlier attempt loaded', async () => {
    const { build } = setup(CASES)
    const done = await build(new ScriptedProvider([reply(code(USES_WORDS), words('wrong')), reply(words('right'))]))
    expect(done.attempts!.map((a) => failed(a.checks))).toEqual([['Summarise the order: empty order'], []])
  }, 300000)

  it('puts back a file written outside the box, so the next attempt can pass', async () => {
    const { mgr, client, build } = setup()
    const provider = new ScriptedProvider([reply(...GOOD.files, { path: 'stray.md', content: 'x\n' }, { path: 'workflow.yaml', content: 'workflow: hacked\n' }), GOOD])
    const done = await build(provider)
    expect(done.attempts!.map((a) => failed(a.checks))).toEqual([['Stayed inside the boxes'], []])
    expect(done.changes.map((c) => c.path)).toEqual([`${BOX}/component.ts`])
    expect(existsSync(join(done.sandbox!, 'stray.md'))).toBe(false)
    expect(readFileSync(join(done.sandbox!, 'workflow.yaml'), 'utf8')).toBe(readFileSync(client('workflow.yaml'), 'utf8'))
    expect(provider.calls[1].prompt).toContain('stray.md')
    mgr.reject(done.id)
  }, 300000)

  it('does not let a new required setting stop the test cases from running', async () => {
    const { mgr, client, build } = setup(CASES)
    const contract = readFileSync(client(`${BOX}/contract.ts`), 'utf8')
    const changed = (settings: string) => ({ path: `${BOX}/contract.ts`, content: contract.replace('export const config = z.object({})', `export const config = z.object(${settings})`) })
    expect(changed('{ must: z.string() }').content).not.toBe(contract)
    const wrong = [code(USES_WORDS), words('wrong')]
    const name = 'Summarise the order: can still run its test cases'

    // the setting is added in contract.ts, and the provider is told to take it out again
    const provider = new ScriptedProvider([reply(...wrong, changed('{ must: z.string() }')), reply(words('right'), changed('{}'))])
    const done = await build(provider, { repairs: 1 })
    expect(done.attempts!.map((a) => failed(a.checks))).toEqual([[name], []])
    expect(done.attempts![0].checks.find((c) => c.name === name)!.detail).toContain('"must"')
    expect(provider.calls[1].prompt).toContain('"must"')
    mgr.reject(done.id)

    // the same when component.ts brings its own settings and leaves contract.ts alone
    const inlined = USES_WORDS.replace('  config,\n', '  config: z.object({ must: z.string() }),\n').replace("import { WORD }", "import { z } from 'zod'\nimport { WORD }")
    const own = await build(new ScriptedProvider([reply(code(inlined), words('wrong'))]), { repairs: 0 })
    expect(failed(own.checks)).toEqual([name])
    expect(() => mgr.accept(own.id)).toThrow(/can still run its test cases.*reason/)
    mgr.reject(own.id)

    // a setting with a default, or one that may be left out, stops nothing
    const fine = await build(new ScriptedProvider([reply(code(USES_WORDS), words('right'), changed('{ a: z.string().default("x"), b: z.number().optional() }'))]), { repairs: 0 })
    expect(failed(fine.checks)).toEqual([])
    expect(fine.checks.find((c) => c.name === 'Summarise the order: empty order')!.status).toBe('pass')
  }, 300000)

  it('runs the saved real cases of the client folder, not ones the code writer edited or made up', async () => {
    const saved = (summary: string) => `box: summary\ncases:\n  - name: from a run\n    input: { order: { total: 5, lines: [] } }\n    expect: { summary: '${summary}' }\n`
    const recorded = (content: string) => ({ path: `${BOX}/tests/recorded.yaml`, content })
    const wrong = [code(USES_WORDS), words('wrong')]
    const name = 'Summarise the order: real case "from a run"'

    const edited = setup()
    mkdirSync(edited.client(`${BOX}/tests`), { recursive: true })
    writeFileSync(edited.client(`${BOX}/tests/recorded.yaml`), saved('right'))
    const done = await edited.build(new ScriptedProvider([reply(...wrong, recorded(saved('wrong')))]), { repairs: 0 })
    expect(done.checks.find((c) => c.name === name)!.status).toBe('fail')
    // the edit is still shown and still counts against the build
    expect(done.changes.find((c) => c.path === `${BOX}/tests/recorded.yaml`)!.allowed).toBe(false)
    expect(failed(done.checks)).toContain('Stayed inside the boxes')
    edited.mgr.reject(done.id)

    const invented = setup()
    const made = await invented.build(new ScriptedProvider([reply(...wrong, recorded(saved('wrong')))]), { repairs: 0 })
    expect(made.checks.filter((c) => c.name === name)).toEqual([])
    expect(failed(made.checks)).toContain('Stayed inside the boxes')
    invented.mgr.reject(made.id)
  }, 300000)

  it('does not accept when any file of a built box changed in the client folder since the build started', async () => {
    const { mgr, client, build } = setup()
    const done = await build(new ScriptedProvider([GOOD]), { repairs: 0 })
    expect(done.changes.map((c) => c.path)).toEqual([`${BOX}/component.ts`])
    const contract = client(`${BOX}/contract.ts`)
    const readme = client(`${BOX}/README.md`)
    const added = client(`${BOX}/helper.ts`)
    const refused = (file: string) => {
      for (const o of [{}, { reason: 'I know' }]) expect(() => mgr.accept(done.id, o)).toThrow(new RegExp(`changed in the client folder.*${file}`))
      expect(existsSync(client(`${BOX}/component.ts`))).toBe(false)
    }

    const before = readFileSync(contract, 'utf8')
    writeFileSync(contract, before + '// tightened while the build ran\n')
    refused('contract\\.ts')
    writeFileSync(contract, before)

    writeFileSync(added, 'export const x = 1\n')
    refused('helper\\.ts')
    rmSync(added)

    const words = readFileSync(readme, 'utf8')
    rmSync(readme)
    refused('README\\.md')
    writeFileSync(readme, words)

    expect(mgr.accept(done.id).status).toBe('accepted')
  }, 300000)

  it('does not let the checks pass because a test case was changed or the cases file was broken', async () => {
    const { build } = setup(CASES)
    const cases = (content: string) => ({ path: `${BOX}/tests/cases.yaml`, content })
    const wrong = reply(code(USES_WORDS), words('wrong'), cases(CASES.replace('right', 'wrong')))
    const provider = new ScriptedProvider([wrong, reply(cases('cases: [unclosed')), reply(words('right'))])
    const done = await build(provider)
    expect(done.attempts!.map((a) => failed(a.checks).length > 0)).toEqual([true, true, false])
    expect(failed(done.attempts![0].checks)).toContain('Summarise the order: kept its test cases')
    expect(done.changes.map((c) => c.path)).toEqual([`${BOX}/component.ts`, `${BOX}/words.ts`])
  }, 300000)
})
