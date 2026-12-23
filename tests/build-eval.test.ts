import { afterAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AiProvider } from '@ap/ai-providers'
import { checkWorkflow, generateClientFiles, catalogOf, readClientIr, writeClientFiles } from '@ap/builder'
import { createRegistry } from '@ap/components'
import { consoleProvider, main, totalOf, type EvalDeps, type RealProvider } from '../tools/build-eval.ts'
import { EVAL_SPECS } from '../tools/build-eval-specs.ts'

/** `pnpm build:eval`: Build it on three fixed specs. These tests never call a model. */
const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..')
mkdirSync(join(repoRoot, '.data'), { recursive: true })
const scratch = mkdtempSync(join(repoRoot, '.data', 'ev-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const setup = (real?: EvalDeps['realProvider']) => {
  const out = join(mkdtempSync(join(scratch, 'r-')), 'report')
  const log: string[] = []
  const realProvider = vi.fn(real ?? (async () => { throw new Error('no real provider in a test') }))
  const run = (argv: string[]) => main(argv, { outDir: out, print: (t) => log.push(t), realProvider })
  const report = () => JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))
  return { out, log, realProvider, run, report, text: () => log.join('\n') }
}

/** Stands in for a real provider: it answers, and writes no code. */
const idle = (log: string[], ready = true): AiProvider => ({
  id: 'anthropic',
  label: 'Anthropic API key',
  check: async () => ({ id: 'anthropic', label: 'Anthropic API key', ready, detail: ready ? 'Key found.' : 'No key. Set ANTHROPIC_API_KEY.', buildMode: 'returns files' }),
  chat: async () => (log.push('<call>'), { text: '{"cases":[]}', provider: 'anthropic', ms: 1 }),
  build: async () => (log.push('<call>'), { text: 'nothing', provider: 'anthropic', ms: 1, written: [] }),
})

describe('build:eval', () => {
  it('has three specs that compile and leave exactly their boxes to Build it', () => {
    const registry = createRegistry()
    expect(EVAL_SPECS).toHaveLength(3)
    for (const s of EVAL_SPECS) {
      const clients = mkdtempSync(join(scratch, 'c-'))
      writeClientFiles(clients, s.id, generateClientFiles(s.spec, catalogOf(registry)).files)
      const result = checkWorkflow(readClientIr(clients, s.id), registry, s.spec)
      expect(result.errors).toEqual([])
      expect(result.needsCode.map((n) => n.nodeId).sort()).toEqual(s.spec.steps.map((x) => x.id).sort())
    }
  })

  it('runs them with the scripted provider when nothing is said, and writes the report', async () => {
    const t = setup()
    expect(await t.run([])).toBe(0)
    expect(t.realProvider).not.toHaveBeenCalled()
    const r = t.report()
    expect(r.provider).toBe('scripted')
    expect(r.specs.map((s: any) => [s.id, s.built, s.boxes, s.fixed.passed === s.fixed.total && s.fixed.total > 0, s.checks.fail, s.attempts])).toEqual([
      ['library-late-fee', 2, 2, true, 0, 1],
      ['room-request', 2, 2, true, 0, 2],
      ['expense-claim', 2, 2, true, 0, 1],
    ])
    expect(r.specs.every((s: any) => s.ms > 0 && existsSync(s.workingCopy))).toBe(true)
    const md = readFileSync(join(t.out, 'report.md'), 'utf8')
    expect(md).toContain('No AI was called')
    expect(md).toContain('| room-request | 2/2 |')
    expect(md).toContain('not known')
  }, 600000)

  it('does nothing with a real provider until --yes, and says what it may spend', async () => {
    const t = setup()
    expect(await t.run(['--provider', 'anthropic'])).toBe(2)
    expect(t.realProvider).not.toHaveBeenCalled()
    expect(t.text()).toContain('at most 15 calls')
    expect(t.text()).toContain('122880 output tokens')
    expect(t.text()).toContain('--yes')
    expect(existsSync(t.out)).toBe(false)
  })

  it('stops on a mistyped option or an unknown name, before anything runs', async () => {
    for (const argv of [['--provder', 'openai'], ['--provider', 'gpt'], ['--provider', 'openai', '--yse'], ['--repairs', '4'], ['--only', 'nothing'], ['openai']]) {
      const t = setup()
      expect(await t.run(argv), argv.join(' ')).toBe(2)
      expect(t.realProvider).not.toHaveBeenCalled()
      expect(existsSync(t.out)).toBe(false)
    }
  })

  it('with --yes prints what it may spend before the first call, and reports what was not built', async () => {
    const log: string[] = []
    const out = join(mkdtempSync(join(scratch, 'r-')), 'report')
    const code = await main(['--', '--provider', 'anthropic', '--yes', '--only', 'library-late-fee', '--repairs', '0'], {
      outDir: out,
      print: (x) => log.push(x),
      realProvider: async () => ({ provider: idle(log), model: 'a-model' }),
    })
    expect(code).toBe(0)
    const plan = log.findIndex((x) => x.includes('at most 3 calls'))
    expect(plan).toBeGreaterThanOrEqual(0)
    expect(plan).toBeLessThan(log.indexOf('<call>'))
    expect(log.filter((x) => x === '<call>')).toHaveLength(3)
    const r = JSON.parse(readFileSync(join(out, 'report.json'), 'utf8'))
    expect(r.model).toBe('a-model')
    expect(r.specs).toHaveLength(1)
    expect(r.specs[0]).toMatchObject({ built: 0, boxes: 2, fixed: { passed: 0 }, attempts: 1 })
    expect(r.specs[0].failed.join(' ')).toContain('did not write component.ts')
  }, 300000)

  it('makes no call when the provider is not ready', async () => {
    const log: string[] = []
    const t = setup(async () => ({ provider: idle(log, false), model: 'm' }))
    expect(await t.run(['--provider', 'anthropic', '--yes'])).toBe(1)
    expect(log).toEqual([])
    expect(t.text()).toContain('No key')
    expect(existsSync(t.out)).toBe(false)
  })

  it('sets up every real provider from the console data folder, without calling it', async () => {
    const dataDir = mkdtempSync(join(scratch, 'd-'))
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ anthropicModel: 'a-model', openaiModel: 'o-model', codexModel: 'c-model' }))
    // only built: check() on the CLI providers would start the program
    const made = async (name: RealProvider) => consoleProvider(name, { JIFFY_DATA_DIR: dataDir })
    for (const name of ['anthropic', 'claude-cli', 'codex-cli', 'deepseek', 'openai', 'compatible'] as const) expect((await made(name)).provider.id).toBe(name)
    expect((await made('anthropic')).model).toBe('a-model')
    expect((await made('openai')).model).toBe('o-model')
    expect((await made('codex-cli')).model).toBe('c-model')
    expect((await made('claude-cli')).model).toBe('the default of the program')
  })

  it('goes on to the next spec when the provider stops with an error, and reports it', async () => {
    const log: string[] = []
    const broken: AiProvider = { ...idle(log), build: async () => { throw new Error('usage limit reached') } }
    const t = setup(async () => ({ provider: broken, model: 'm' }))
    expect(await t.run(['--provider', 'anthropic', '--yes'])).toBe(0)
    expect(t.report().specs.map((s: any) => [s.built, s.error, s.fixed.passed])).toEqual([
      [0, 'usage limit reached', 0],
      [0, 'usage limit reached', 0],
      [0, 'usage limit reached', 0],
    ])
    expect(readFileSync(join(t.out, 'report.md'), 'utf8')).toContain('Error: usage limit reached')
  }, 300000)

  it('gives a total cost only when every spec has one', () => {
    expect(totalOf([{ costUsd: 0.5 }, { costUsd: 0.25 }], 'costUsd')).toBe(0.75)
    expect(totalOf([{ costUsd: 0.5 }, undefined], 'costUsd')).toBeUndefined()
  })
})
