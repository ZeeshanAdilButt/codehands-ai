import { mkdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { ANTHROPIC_MAX_TOKENS, ChatApiProvider, DEFAULT_ANTHROPIC_MODEL, ProviderRegistry, ScriptedProvider, SettingsStore, type AiProvider, type Usage } from '@ap/ai-providers'
import { EnvVault, FileVault } from '@ap/adapters'
import { BuildManager, DEFAULT_REPAIRS, MAX_REPAIRS, catalogOf, generateClientFiles, writeClientFiles, type BuildRecord } from '@ap/builder'
import { createRegistry } from '@ap/components'
import { chatApis } from '../apps/control-api/src/chat-apis.ts'
import { EVAL_SPECS, type EvalSpec } from './build-eval-specs.ts'

/**
 * How good is Build it? Runs it on three fixed invented processes and writes a short report to .data/build-eval/.
 *   pnpm build:eval                                  scripted answers, no AI, no cost
 *   pnpm build:eval --provider claude-cli            says what a real run may spend, and calls nothing
 *   pnpm build:eval --provider claude-cli --yes      runs it
 */

const REAL = ['anthropic', 'claude-cli', 'codex-cli', 'deepseek', 'openai', 'compatible'] as const
export type RealProvider = (typeof REAL)[number]
const USAGE = `pnpm build:eval [--provider scripted|${REAL.join('|')}] [--yes] [--only ${EVAL_SPECS.map((s) => s.id).join('|')}] [--repairs 0..${MAX_REPAIRS}]`

export interface EvalDeps {
  /** Where the report and the working copies go. It must be inside the repository, so the built code finds its imports. */
  outDir?: string
  print?: (text: string) => void
  realProvider?: (name: RealProvider) => Promise<{ provider: AiProvider; model: string }>
}

export interface SpecResult {
  id: string
  boxes: number
  built: number
  /** The test cases written in the spec: the same in every run. */
  fixed: { passed: number; total: number }
  checks: { pass: number; fail: number; notRun: number }
  attempts: number
  ms: number
  usage?: Usage
  error?: string
  failed: string[]
  notRun: string[]
  workingCopy: string
}

const repoRoot = fileURLToPath(new URL('..', import.meta.url))

/** The provider as the console would set it up: keys from the environment or AI settings, the model from AI settings. */
export async function consoleProvider(name: RealProvider, env: NodeJS.ProcessEnv = process.env): Promise<{ provider: AiProvider; model: string }> {
  const dataDir = env.JIFFY_DATA_DIR ?? join(repoRoot, '.data', 'console')
  const settings = new SettingsStore(join(dataDir, 'settings.json'))
  const keys = new FileVault({ file: join(dataDir, 'ai-keys.enc.json'), keyFile: join(dataDir, 'ai-keys.key'), passphrase: env.JIFFY_VAULT_KEY })
  const apis = chatApis(env, new EnvVault(env), {
    savedChatKey: async (id) => {
      const saved = await keys.get(id)
      return saved ? JSON.parse(saved) : undefined
    },
  })
  const registry = new ProviderRegistry({ settings, env, extra:apis.map((api) => new ChatApiProvider(api, () => settings.read()[`${api.id}Model`])) })
  const s = settings.read()
  const api = apis.find((a) => a.id === name)
  const model = api
    ? s[`${api.id}Model`]?.trim() || api.defaultModel
    : name === 'anthropic'
      ? s.anthropicModel || DEFAULT_ANTHROPIC_MODEL
      : (name === 'claude-cli' ? s.claudeModel : s.codexModel) || 'the default of the program'
  return { provider: registry.get(name), model }
}

const WHO_PAYS: Record<RealProvider, string> = {
  anthropic: 'your Anthropic API key, per token',
  'claude-cli': 'whatever Claude Code is signed in with: your subscription, or an API key if AI settings let it use one',
  'codex-cli': 'whatever Codex is signed in with: your ChatGPT plan, or an API key',
  deepseek: 'your DeepSeek key, per token',
  openai: 'your OpenAI key, per token',
  compatible: 'the key of your OpenAI-compatible service',
}

function spendPlan(name: RealProvider, specs: EvalSpec[], repairs: number): string {
  const boxes = specs.reduce((n, s) => n + s.spec.steps.length, 0)
  const calls = boxes + specs.length * (1 + repairs)
  const size =
    name === 'anthropic'
      ? `Each call can answer with at most ${ANTHROPIC_MAX_TOKENS} tokens, so at most ${calls * ANTHROPIC_MAX_TOKENS} output tokens, plus the input.`
      : name === 'claude-cli' || name === 'codex-cli'
        ? 'A call that builds code is a whole agent session of up to 15 minutes. What it uses is not capped.'
        : 'No limit on the size of an answer is set.'
  return [
    `What a run with ${name} may spend:`,
    `- ${specs.length} spec(s) with ${boxes} boxes: at most ${calls} calls (one per box for extra test cases, then per spec one build and up to ${repairs} repair(s)).`,
    `- ${size}`,
    `- Paid by ${WHO_PAYS[name]}.`,
    '- The amount of money is not known before the run: no price list is kept here.',
  ].join('\n')
}

async function runSpec(s: EvalSpec, provider: AiProvider, repairs: number, out: string): Promise<SpecResult> {
  const registry = createRegistry()
  const catalog = catalogOf(registry)
  const clientsDir = join(out, 'clients')
  writeClientFiles(clientsDir, s.id, generateClientFiles(s.spec, catalog).files)
  const builds = new BuildManager({ repoRoot, clientsDir, dataDir: join(out, 'data'), registry, catalog, librarySrc: join(repoRoot, 'packages', 'components', 'src') })
  const started = Date.now()
  const { id } = builds.start(s.id, 'all', provider, { repairs })
  await builds.idle()
  // the build is neither accepted nor rejected: the working copy stays, so the code can be read
  return resultOf(s, builds.get(id)!, Date.now() - started)
}

function resultOf(s: EvalSpec, rec: BuildRecord, ms: number): SpecResult {
  const labels = s.spec.steps.map((x) => x.label)
  const of = (label: string) => rec.checks.filter((c) => c.name.startsWith(`${label}: `))
  const shared = rec.checks.filter((c) => !labels.some((l) => c.name.startsWith(`${l}: `)))
  const sharedPass = shared.length > 0 && shared.every((c) => c.status === 'pass')
  const built = labels.filter((l) => sharedPass && of(l).some((c) => c.name === `${l}: loads` && c.status === 'pass') && of(l).every((c) => c.status !== 'fail'))
  const lines = (status: string) => rec.checks.filter((c) => c.status === status).map((c) => `${c.name}: ${c.detail.replace(/\s+/g, ' ').slice(0, 300)}`)
  const error = rec.error
  return {
    id: s.id,
    boxes: labels.length,
    built: built.length,
    fixed: { passed: rec.checks.filter((c) => c.testCase === 'own' && c.status === 'pass').length, total: s.spec.tests.length },
    checks: { pass: lines('pass').length, fail: lines('fail').length, notRun: lines('not run').length },
    attempts: rec.attempts?.length ?? 0,
    ms,
    ...(rec.usage ? { usage: rec.usage } : {}),
    ...(error ? { error } : {}),
    failed: lines('fail'),
    notRun: lines('not run'),
    workingCopy: rec.sandbox ?? '',
  }
}

/** A total only when every spec has the figure: a part of the cost is not the cost. */
export function totalOf(usages: (Usage | undefined)[], key: keyof Usage): number | undefined {
  return usages.every((u) => u?.[key] !== undefined) ? usages.reduce((sum, u) => sum + u![key]!, 0) : undefined
}

const known = (n: number | undefined, digits = 0) => (n === undefined ? 'not known' : n.toFixed(digits))
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`

interface Report {
  provider: string
  model: string
  repairs: number
  startedAt: string
  specs: SpecResult[]
}

function markdown(r: Report): string {
  const sum = (f: (s: SpecResult) => number) => r.specs.reduce((n, s) => n + f(s), 0)
  const row = (name: string, built: number, boxes: number, passed: number, total: number, pass: number, fail: number, notRun: number, attempts: number, ms: number, tokensIn?: number, tokensOut?: number, costUsd?: number) =>
    `| ${name} | ${built}/${boxes} | ${passed}/${total} | ${pass} / ${fail} / ${notRun} | ${attempts} | ${seconds(ms)} | ${known(tokensIn)} / ${known(tokensOut)} | ${known(costUsd, 4)} |`
  const usages = r.specs.map((s) => s.usage)
  return [
    '# Build it evaluation',
    '',
    r.provider === 'scripted' ? 'Provider: scripted. No AI was called: the answers are prepared, so this only shows that the harness works.' : `Provider: ${r.provider}. Model: ${r.model}.`,
    `Started ${r.startedAt}. Repairs allowed per spec: ${r.repairs}.`,
    '',
    '| Spec | Boxes built | Fixed cases passed | Checks passed / failed / not run | Attempts | Time | Tokens in / out | Cost (USD) |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
    ...r.specs.map((s) => row(s.id, s.built, s.boxes, s.fixed.passed, s.fixed.total, s.checks.pass, s.checks.fail, s.checks.notRun, s.attempts, s.ms, s.usage?.tokensIn, s.usage?.tokensOut, s.usage?.costUsd)),
    row('Total', sum((s) => s.built), sum((s) => s.boxes), sum((s) => s.fixed.passed), sum((s) => s.fixed.total), sum((s) => s.checks.pass), sum((s) => s.checks.fail), sum((s) => s.checks.notRun), sum((s) => s.attempts), sum((s) => s.ms), totalOf(usages, 'tokensIn'), totalOf(usages, 'tokensOut'), totalOf(usages, 'costUsd')),
    '',
    ...r.specs.flatMap((s) => [
      `## ${s.id}`,
      `Working copy with the code: ${relative(repoRoot, s.workingCopy).replace(/\\/g, '/') || 'none'}`,
      ...(s.error ? [`Error: ${s.error}`] : []),
      ...(s.failed.length ? ['', 'Failed:', ...s.failed.map((l) => `- ${l}`)] : []),
      ...(s.notRun.length ? ['', 'Not run:', ...s.notRun.map((l) => `- ${l}`)] : []),
      '',
    ]),
    '## How to read this',
    '- A box is built when its code loads, none of its own checks failed, and the type check, the code rules and "stayed inside the boxes" passed.',
    '- Fixed cases are the ones written in the specs, so compare providers by them. The other checks include cases the AI wrote itself, which can be wrong.',
    '- The AI is shown the fixed cases, so passing them does not prove the code is right for other input. Read the code.',
    '- Tokens and cost are what the provider reported, never estimated. Time includes the type check and the tests.',
    '',
  ].join('\n')
}

export async function main(argv: string[], deps: EvalDeps = {}): Promise<number> {
  const print = deps.print ?? ((text: string) => console.log(text))
  let values: { provider?: string; yes?: boolean; only?: string; repairs?: string }
  try {
    // pnpm may pass a "--" through
    values = parseArgs({ args: argv[0] === '--' ? argv.slice(1) : argv, options: { provider: { type: 'string' }, yes: { type: 'boolean' }, only: { type: 'string' }, repairs: { type: 'string' } } }).values
  } catch (e) {
    print(`${(e as Error).message}\n${USAGE}`)
    return 2
  }
  // never the last provider used in the console: without a name nothing real is called
  const name = values.provider ?? 'scripted'
  const specs = values.only ? EVAL_SPECS.filter((s) => s.id === values.only) : EVAL_SPECS
  const repairs = Number(values.repairs ?? DEFAULT_REPAIRS)
  const wrong =
    name !== 'scripted' && !(REAL as readonly string[]).includes(name)
      ? `There is no provider called ${name}.`
      : !specs.length
        ? `There is no spec called ${values.only}.`
        : !Number.isInteger(repairs) || repairs < 0 || repairs > MAX_REPAIRS
          ? `The number of repairs must be 0 to ${MAX_REPAIRS}.`
          : undefined
  if (wrong) {
    print(`${wrong}\n${USAGE}`)
    return 2
  }

  let real: { provider: AiProvider; model: string } | undefined
  if (name !== 'scripted') {
    print(spendPlan(name as RealProvider, specs, repairs))
    if (!values.yes) {
      print('Nothing was called. Add --yes to run it.')
      return 2
    }
    real = await (deps.realProvider ?? consoleProvider)(name as RealProvider)
    const ready = await real.provider.check()
    if (!ready.ready) {
      print(`Nothing was called. ${ready.detail}`)
      return 1
    }
    if (ready.login) print(ready.login.summary)
  }

  const report: Report = { provider: name, model: real?.model ?? 'none', repairs, startedAt: new Date().toISOString(), specs: [] }
  const out = deps.outDir ?? join(repoRoot, '.data', 'build-eval', report.startedAt.replace(/[:.]/g, '-'))
  mkdirSync(out, { recursive: true })
  for (const s of specs) {
    print(`Building ${s.id}...`)
    report.specs.push(await runSpec(s, real?.provider ?? new ScriptedProvider(s.script), repairs, out))
    // written after every spec, so a run that is stopped keeps what it paid for
    writeFileSync(join(out, 'report.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(out, 'report.md'), markdown(report))
  }
  print(`\n${markdown(report)}\nReport: ${join(out, 'report.md')}`)
  return 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).then((code) => (process.exitCode = code), (e) => {
    console.error((e as Error).message)
    process.exitCode = 1
  })
}
