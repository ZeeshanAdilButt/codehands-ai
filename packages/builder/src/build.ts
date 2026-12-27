import { childEnv } from '@ap/ports'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { findExecutable, runProcess, type AiProvider, type ProviderError, type ProviderId, type Usage } from '@ap/ai-providers'
import { parse as parseYaml } from 'yaml'
import type { CatalogEntry } from './catalog.ts'
import { checkWorkflow, clientSlug, importComponent, readClientIr } from './client.ts'
import { BoxFault } from './isolation/runner.ts'
import { checkPart, type Issue } from './isolation/stand-in.ts'
import { componentOf, freezeComponents, refreezeCode, sha } from './freeze.ts'
import { codeRuleBreaks, isCodeFile, notLoadable } from './code-rules.ts'
import { CaseNeeds, RECORDED_CASES, caseContext, readRecordedCases, withoutPaths, type RecordedCall } from './box-cases.ts'
import { addExtraCases, contractOf, type ExtraCases } from './ai-cases.ts'
import { casesOfText, casesPath, keptCases, textOf, type BoxCase as Case } from './case-file.ts'
import type { ComponentRegistry, ComponentDef } from '@ap/core'
import { tmpdir } from 'node:os'

export interface FileChange {
  path: string
  kind: 'added' | 'changed'
  diff: string
  /** Inside the boxes being built, so it may be accepted. Anything else is shown but never copied back. */
  allowed: boolean
}

export interface CheckLine {
  name: string
  status: 'pass' | 'fail' | 'not run'
  detail: string
  /** Set on the line of one test case, saying where the case came from: the folder, the AI (tests/cases.yaml) or a saved run. */
  testCase?: 'own' | 'ai' | 'real'
}

export type BuildStatus = 'running' | 'review' | 'accepted' | 'rejected' | 'failed'

/** One call to the provider and the checks of what it left in the working copy. */
export interface BuildAttempt {
  /** 1 is the first build. 2 and up are repairs: the provider got the failing checks of the one before. */
  n: number
  startedAt: string
  finishedAt?: string
  summary?: string
  /** The provider stopped with an error during this attempt. */
  error?: string
  checks: CheckLine[]
  /** What the call used, as far as the provider reported it. */
  usage?: Usage
}

/** Extra attempts after failed checks: how many when nothing is said, and the most that can be asked for. */
export const DEFAULT_REPAIRS = 2
export const MAX_REPAIRS = 3

export interface BuildRecord {
  id: string
  client: string
  boxes: string[]
  provider: ProviderId
  status: BuildStatus
  startedAt: string
  finishedAt?: string
  summary?: string
  error?: string
  changes: FileChange[]
  /** The checks of the last attempt: what Accept looks at. */
  checks: CheckLine[]
  /** How many extra attempts this build may make when checks fail. Absent on builds made before repairs existed. */
  repairs?: number
  /** Every attempt with its own checks, oldest first. Absent on builds made before repairs existed. */
  attempts?: BuildAttempt[]
  /** The extra test cases asked for before the code was written, per box. Absent on builds made before. */
  extraCases?: ExtraCases[]
  /** Tokens and cost of the whole build. A figure is here only when every call reported it: absent means unknown. */
  usage?: Usage
  /** Where the sandboxed working copy lives, until the owner accepts or rejects. */
  sandbox?: string
  /** Hash of each file of the built boxes as the client folder had it when the working copy was made. Absent on builds made before. */
  startedFrom?: Record<string, string>
  /** Paths (relative to the client folder) written into the project when the owner accepted. The Commit button offers these. */
  accepted?: string[]
  /** Set when the owner accepted although checks had failed: why, which checks, who and when. */
  override?: { reason: string; failed: CheckLine[]; at: string; by?: string }
}

export interface BuildEnv {
  repoRoot: string
  clientsDir: string
  /** Console data folder (.data/console). Sandboxes and build records live here. */
  dataDir: string
  registry: ComponentRegistry
  catalog: CatalogEntry[]
  /** Folder with the library's component sources, shown to the model as examples. */
  librarySrc: string
  /** Where the code of a step is that comes with the platform but not in `librarySrc`, such as one of a blueprint. */
  stepSource?: (use: string) => string | undefined
  /** The tsconfig the working copy extends. Defaults to the repository's. A project passes its vendored SDK's. */
  tsconfigBase?: string
  /** The type checker to run. Defaults to the repository's own tsc, else one on PATH. The packaged app passes the one it ships. */
  tsc?: { command: string; prefixArgs?: string[]; env?: NodeJS.ProcessEnv }
}

const AUX = ['reference', 'tsconfig.json', 'BUILD_TASK.md', '.jiffy']
const isAux = (p: string) => AUX.some((a) => p === a || p.startsWith(a + '/'))

function walk(dir: string, base = dir, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules') continue
    const p = join(dir, n)
    if (statSync(p).isDirectory()) walk(p, base, out)
    else out.push(relative(base, p).replace(/\\/g, '/'))
  }
  return out
}

/** The hash of a file, or undefined when there is no such file. */
const hashOf = (file: string) => (existsSync(file) ? sha(readFileSync(file, 'utf8')) : undefined)

const words = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2))

/** The library components closest to a box: same kind first, then shared words. */
export function nearestComponents(catalog: CatalogEntry[], kind: string, text: string, n = 3): CatalogEntry[] {
  const mine = words(text)
  return catalog
    .map((c) => ({ c, score: (c.kind === kind ? 3 : 0) + [...words(c.name + ' ' + c.description)].filter((w) => mine.has(w)).length }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .map((x) => x.c)
}

export const BUILD_SYSTEM = `You write component code for Code Hands AI, a platform that runs workflows made of boxes. You work inside one small folder. Rules you must follow:
- Change only files under components/<folder>/<name>/ for the boxes named in BUILD_TASK.md. Write component.ts there. Do not edit contract.ts unless it is plainly wrong, and then say why.
- A component default-exports defineComponent({...}) imported from '@ap/components'. Use the shapes in contract.ts (config, input, output). Named exits use exit('name', output) from '@ap/core'.
- A component never imports another component, never opens a database or API itself (it asks ctx for a named connection), and never knows the rest of the workflow.
- Look at the example files that BUILD_TASK.md names for the style of the existing library. Do not copy their names.
- A box asks a model in one way only: const p = await ctx.prompt(config.prompt, { ...values }), then const res = await ctx.model.generate({ model: config.model, prompt: p.text, meta: { promptKey: config.prompt }, schema: z.toJSONSchema(output, { io: 'input' }) }). The answer is in res.json. ctx.model has no other method.
- The test cases in tests/cases.yaml are written already and your code must pass them. Do not change or remove a test case that is already there.
- Import only 'zod', '@ap/core', '@ap/components', '@ap/ports', files in the component's own folder and '../../../schemas/'. A build that imports anything else fails.
- Do not use process, fetch, WebSocket, require, eval, Function or globalThis, and import no node: module. Settings come from config, outside systems from ctx.connections and ctx.tools.
- When the client folder has tables.yaml, those are the client's own database tables. A box reaches them only through ctx.tools.call, never with SQL: table-insert {table, row} returns {inserted} (false when the key is already there); table-find {table, where?, limit?} returns {rows}; table-update {table, key, set} returns {updated}; table-claim {table, key, about} takes a key once and returns {mine, runId, at, about}, where mine is false when another step or run took it before. Name the ones you use in the component's tools field, and prefer writing from an action box. Dates are YYYY-MM-DD and timestamps carry their zone. Do not change tables.yaml.
- Do not install packages. Do not use the network. Do not write secrets. Write no em dashes.
Finish with a short plain summary of what you wrote.`

function taskText(client: string, boxes: { id: string; label: string; use: string; purpose?: string }[], examples: Record<string, string[]>, goal?: string): string {
  return [
    `# Build task for ${client}`,
    ...(goal ? ['', 'Workflow goal from the saved plan (background only)', JSON.stringify(goal)] : []),
    '',
    'Build these components. Each has a folder under components/ with contract.ts, README.md and tests/cases.yaml already written. Add component.ts.',
    `A folder may also have ${RECORDED_CASES}: real inputs and outputs saved from runs. The code must give those same outputs. Do not change that file; a change to it is not accepted.`,
    '',
    ...boxes.flatMap((b) => [
      `## ${b.label} (${b.use})`,
      b.purpose ?? '',
      `Folder: components/${b.use}/`,
      `Examples to read first: ${examples[b.id]?.join(', ') || 'none'}`,
      '',
    ]),
    'The workflow that uses them is in workflow.yaml. The data shapes are in schemas/.',
  ].join('\n')
}

/** Without a filter, Node 22 on Windows copies to a garbled folder when the path is not plain ASCII. */
const KEEP_PATHS = { filter: () => true }

/**
 * Puts the code of a step in the working copy as an example and returns its path there, or undefined when its code is
 * not found. A blueprint's step gets a folder of its own, because the shapes it imports have the same file name in each.
 */
function copyExample(env: BuildEnv, dir: string, use: string): string | undefined {
  const lib = join(env.librarySrc, `${use}.ts`)
  const from = existsSync(lib) ? lib : env.stepSource?.(use)
  if (!from || !existsSync(from)) return undefined
  const to = from === lib ? `reference/${use}.ts` : `reference/${use}/component.ts`
  mkdirSync(dirname(join(dir, to)), { recursive: true })
  cpSync(from, join(dir, to), KEEP_PATHS)
  const shapes = join(dirname(from), 'schemas.ts')
  if (from !== lib && existsSync(shapes)) cpSync(shapes, join(dirname(join(dir, to)), 'schemas.ts'), KEEP_PATHS)
  return to
}

/** Makes a working copy of the client folder, with the library examples and a tsconfig, and returns its path. */
export function prepareSandbox(env: BuildEnv, client: string, id: string, boxes: { id: string; label: string; use: string; purpose?: string; kind: string }[], goal?: string): string {
  const src = join(env.clientsDir, clientSlug(client))
  const dir = join(env.dataDir, 'sandboxes', `${clientSlug(client)}-${id}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  cpSync(src, dir, { recursive: true, filter: (s) => !/[\\/](node_modules|\.jiffy)([\\/]|$)/.test(s) })
  // a step without code to show is passed over for the next nearest one, so the task never names an example that is not there
  const examples: Record<string, string[]> = {}
  for (const b of boxes) {
    examples[b.id] = []
    for (const c of nearestComponents(env.catalog, b.kind, `${b.use} ${b.label} ${b.purpose ?? ''}`, env.catalog.length)) {
      const at = copyExample(env, dir, c.name)
      if (at) examples[b.id].push(at)
      if (examples[b.id].length === 3) break
    }
  }
  for (const f of ['define.ts', 'schemas.ts']) {
    const from = join(env.librarySrc, f)
    if (existsSync(from)) {
      mkdirSync(dirname(join(dir, 'reference', f)), { recursive: true })
      cpSync(from, join(dir, 'reference', f), KEEP_PATHS)
    }
  }
  writeFileSync(join(dir, 'BUILD_TASK.md'), taskText(client, boxes, examples, goal))
  // the working copy can be outside the repository, where zod and the types of Node are not found by looking upwards: say where they are
  const at = (...p: string[]) => [join(env.repoRoot, ...p).replace(/\\/g, '/')]
  const paths = env.tsconfigBase ? {} : { typeRoots: at('node_modules', '@types'), paths: { zod: at('node_modules', 'zod'), ...Object.fromEntries(['core', 'ports', 'components'].map((n) => [`@ap/${n}`, at('packages', n, 'src', 'index.ts')])) } }
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ extends: (env.tsconfigBase ?? join(env.repoRoot, 'tsconfig.json')).replace(/\\/g, '/'), compilerOptions: { noEmit: true, ...paths }, include: ['components/**/*.ts', 'schemas/**/*.ts'] }, null, 2),
  )
  return dir
}

// ---- Diff and checks ----------------------------------------------------------------------------------------

async function unifiedDiff(a: string | undefined, b: string, name: string): Promise<string> {
  if (a === undefined) return b.split('\n').map((l) => '+' + l).join('\n')
  const tmp = mkdtempSync(join(tmpdir(), 'jiffy-diff-'))
  try {
    writeFileSync(join(tmp, 'a'), a)
    writeFileSync(join(tmp, 'b'), b)
    const git = findExecutable('git')
    if (!git) return `(changed: ${name})`
    const r = await runProcess(git, ['diff', '--no-index', '--no-color', '-U3', 'a', 'b'], { cwd: tmp, env: childEnv() })
    return r.stdout.split('\n').slice(4).join('\n')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export async function diffSandbox(clientDir: string, sandbox: string, allowedPrefixes: string[]): Promise<FileChange[]> {
  const out: FileChange[] = []
  for (const p of walk(sandbox)) {
    if (isAux(p)) continue
    const mine = join(sandbox, p)
    const orig = join(clientDir, p)
    const now = readFileSync(mine, 'utf8')
    const before = existsSync(orig) ? readFileSync(orig, 'utf8') : undefined
    if (before === now) continue
    out.push({ path: p, kind: before === undefined ? 'added' : 'changed', diff: await unifiedDiff(before, now, p), allowed: allowedPrefixes.some((pre) => p.startsWith(pre)) && !p.endsWith(RECORDED_CASES) })
  }
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

function tscCommand(repoRoot: string): string | undefined {
  for (const n of ['tsc.cmd', 'tsc']) {
    const f = join(repoRoot, 'node_modules', '.bin', n)
    if (existsSync(f)) return f
  }
  return findExecutable('tsc')
}

export async function typeCheck(env: Pick<BuildEnv, 'repoRoot' | 'tsc'>, sandbox: string): Promise<CheckLine> {
  const tsc = env.tsc?.command ?? tscCommand(env.repoRoot)
  if (!tsc) return { name: 'Type check', status: 'not run', detail: 'The TypeScript compiler was not found. Run pnpm install.' }
  const r = await runProcess(tsc, [...(env.tsc?.prefixArgs ?? []), '--noEmit', '-p', 'tsconfig.json', '--pretty', 'false'], { cwd: sandbox, timeoutMs: 240_000, env: env.tsc?.env ?? childEnv() })
  if (r.code === 0) return { name: 'Type check', status: 'pass', detail: 'No type errors.' }
  const lines = (r.stdout + r.stderr).split(/\r?\n/).filter((l) => /error TS\d+/.test(l)).map((l) => l.replace(sandbox.replace(/\\/g, '/') + '/', ''))
  return { name: 'Type check', status: 'fail', detail: (lines.slice(0, 12).join('\n') || (r.stdout + r.stderr).slice(0, 600)).trim() }
}

const caseName = (label: string, name: unknown) => (typeof name === 'string' && name.startsWith(label) ? name : `${label}: ${name ?? 'case'}`)

/** Every case of the folder as "not run", so a component that could not be tried does not make its cases disappear. */
function unrun(casesFile: string | undefined, label: string, why: string): CheckLine[] {
  if (!casesFile) return []
  return [
    ...casesIn(casesFile).map((c): CheckLine => ({ name: caseName(label, c.name), status: 'not run', detail: why, testCase: c.writtenBy === 'AI' ? 'ai' : 'own' })),
    ...readRecordedCases(dirname(dirname(casesFile))).map((c): CheckLine => ({ name: `${label}: real case "${c.name}"`, status: 'not run', detail: why, testCase: 'real' })),
  ]
}

const fits = (i: { path: PropertyKey[]; message: string }) => `${i.path.map(String).join('.')} ${i.message}`

function subset(want: unknown, got: unknown): boolean {
  if (want && typeof want === 'object' && !Array.isArray(want)) return !!got && typeof got === 'object' && Object.entries(want).every(([k, v]) => subset(v, (got as any)[k]))
  if (Array.isArray(want)) return Array.isArray(got) && want.length === got.length && want.every((w, i) => subset(w, got[i]))
  return want === got
}


/** A case that threw: "not run" when it needed something a case cannot give back (see caseContext), else a failure. */
function thrown(name: string, e: unknown): CheckLine {
  const msg = (e as Error).message
  if (e instanceof BoxFault) return { name, status: 'fail', detail: msg }
  return e instanceof CaseNeeds ? { name, status: 'not run', detail: msg } : { name, status: 'fail', detail: `It threw: ${msg}` }
}

/** The longest one test case of a box run apart from the server may take. */
const CASE_SECONDS = 30

/** One run of a box for a case. A box run apart is stopped when it takes too long; one in this process cannot be. */
async function runFor(def: ComponentDef, input: unknown, config: unknown, c?: { calls?: RecordedCall[] }): Promise<any> {
  // the box's own process makes the real checks of its input, so it is given what the case gave
  const given = def.isolated ? input : def.input.parse(input)
  const limit = new AbortController()
  const timer = def.isolated ? setTimeout(() => limit.abort(new BoxFault(`It did not finish in ${CASE_SECONDS} seconds`)), CASE_SECONDS * 1000) : undefined
  try {
    return await def.run({ input: given, config, ctx: caseContext(c, limit.signal) })
  } finally {
    clearTimeout(timer)
  }
}

/** The settings a config schema insists on: what is wrong with giving it none, as a plain case does. */
function neededSettings(config: unknown): string[] {
  const r = (config as ComponentDef['config'] | undefined)?.safeParse({})
  return !r || r.success ? [] : r.error.issues.map((i) => i.path.map(String).join('.'))
}

/**
 * Runs a component's own cases: the input must fit the contract, and when the case expects an object, the
 * output must contain it. Cases written as a sentence cannot be checked by a machine and are listed as such.
 * `neededBefore` is given by a build: the settings the contract insisted on before the code was written. A new one
 * fails, since it would turn the cases into "not run" and nothing would be left to check the code.
 */
export async function runComponentCases(componentFile: string, casesFile: string | undefined, label: string, neededBefore?: string[]): Promise<CheckLine[]> {
  const lines: CheckLine[] = []
  let def: ComponentDef
  try {
    def = (await importComponent(componentFile)).default as ComponentDef
    if (!def?.run || !def.input || !def.output || !def.config) throw new Error('no defineComponent default export')
    lines.push({ name: `${label}: loads`, status: 'pass', detail: `${def.name} (${def.kind})` })
  } catch (e) {
    return [{ name: `${label}: loads`, status: 'fail', detail: (e as Error).message }, ...unrun(casesFile, label, 'The component does not load.')]
  }
  const added = neededBefore ? neededSettings(def.config).filter((s) => !neededBefore.includes(s)) : []
  if (added.length) {
    const which = added.map((s) => `"${s}"`).join(', ')
    lines.push({ name: `${label}: can still run its test cases`, status: 'fail', detail: `The component now requires a setting that it did not before this build: ${which}. The test cases give no settings, so they cannot run. Remove it, make it optional or give it a default, in contract.ts and component.ts.` })
  }
  const cases: Case[] = casesFile && existsSync(casesFile) ? ((parseYaml(readFileSync(casesFile, 'utf8')) as any)?.cases ?? []) : []
  for (const c of cases) {
    const line = await runCase(def, c, caseName(label, c.name))
    lines.push({ ...line, testCase: c.writtenBy === 'AI' ? 'ai' : 'own' })
  }
  // real cases saved from runs: the same input and settings must still give the same answer
  if (casesFile) lines.push(...(await runRecordedCases(def, dirname(dirname(casesFile)), label)).map((l): CheckLine => ({ ...l, testCase: 'real' })))
  return lines
}

async function runCase(def: ComponentDef, c: Case, name: string): Promise<CheckLine> {
  if (c.input === undefined) return { name, status: 'not run', detail: 'The case has no input, so it was not run.' }
  const cfg = def.config.safeParse({})
  let wrong: Issue[] | undefined
  try {
    wrong = await checkPart(def, 'input', c.input)
  } catch (e) {
    return thrown(name, e)
  }
  const settings = { name, status: 'not run' as const, detail: 'The component needs settings that a plain case does not give.' }
  if (wrong) {
    if (c.refused === true) return { name, status: 'pass', detail: 'The contract refuses this input, so the code never sees it.' }
    // skeleton cases with <type> placeholders are not real inputs yet
    const skeleton = /<\w+>/.test(JSON.stringify(c.input))
    return { name, status: skeleton ? 'not run' : 'fail', detail: skeleton ? 'The case is still a placeholder.' : `The input does not fit the contract: ${wrong.map(fits).join('; ')}` }
  }
  if (c.refused !== true && (typeof c.expect !== 'object' || c.expect === null)) return { name, status: 'not run', detail: 'The expectation is written in words, so only the contract was checked.' }
  if (!cfg.success) return settings
  try {
    // a plain case gives no model or tool answers: a box that needs one is reported, not faked
    const r = await runFor(def, c.input, cfg.data)
    const got = r && typeof r === 'object' && '$port' in r ? r.output : r
    if (c.refused === true) return { name, status: 'fail', detail: `It should have refused this input, but it returned ${JSON.stringify(got)}` }
    return subset(c.expect, got) ? { name, status: 'pass', detail: 'Output matches.' } : { name, status: 'fail', detail: `Expected ${JSON.stringify(c.expect)} but got ${JSON.stringify(got)}` }
  } catch (e) {
    if (c.refused !== true || e instanceof CaseNeeds || e instanceof BoxFault) return thrown(name, e)
    // a TypeError or the like is the code breaking on the input, not the code turning it down
    const crashed = e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError
    return crashed ? { name, status: 'fail', detail: `It crashed instead of refusing the input: ${(e as Error).message}` } : { name, status: 'pass', detail: `It refused the input: ${(e as Error).message}` }
  }
}

async function runRecordedCases(def: ComponentDef, componentDir: string, label: string): Promise<CheckLine[]> {
  const lines: CheckLine[] = []
  for (const c of readRecordedCases(componentDir)) {
    const name = `${label}: real case "${c.name}"`
    if (c.needs?.length) {
      lines.push({ name, status: 'not run', detail: `In the run this box also used ${c.needs.join(', ')}, which a test case cannot give back.` })
      continue
    }
    const cfg = def.config.safeParse(c.config ?? {})
    if (!cfg.success) {
      lines.push({ name, status: 'fail', detail: `The settings from the run no longer fit the component: ${cfg.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}` })
      continue
    }
    try {
      const wrong = await checkPart(def, 'input', c.input)
      if (wrong) {
        lines.push({ name, status: 'fail', detail: `The input from the run no longer fits the contract: ${wrong.map((i) => `${i.path.map(String).join('.')} ${i.message}`).join('; ')}` })
        continue
      }
      const r = await runFor(def, c.input, cfg.data, c)
      const got = r && typeof r === 'object' && '$port' in r ? r.output : r
      const want = withoutPaths(c.expect, c.ignore)
      lines.push(subset(want, got) ? { name, status: 'pass', detail: 'Gives the same answer as in the run.' } : { name, status: 'fail', detail: `In the run it gave ${JSON.stringify(want)}, now it gives ${JSON.stringify(got)}` })
    } catch (e) {
      lines.push(thrown(name, e))
    }
  }
  return lines
}

// ---- Code rules ---------------------------------------------------------------------------------------------

/**
 * The "Code rules" line for the boxes that have code, checked on the working copy at `dir`. `broken` names the boxes
 * whose code breaks a rule: it must not be loaded or run. Only code that passes is loaded, to see that it can be.
 * A file that is not valid code cannot run, so it is left to the test cases to say that it does not load.
 */
async function codeRules(dir: string, boxes: { use: string }[]): Promise<{ line: CheckLine; broken: Set<string> }> {
  const found: string[] = []
  const broken = new Set<string>()
  let checked = 0
  for (const { use } of boxes) {
    const folder = join(dir, 'components', use)
    const file = join(folder, 'component.ts')
    if (!existsSync(file)) continue
    checked++
    const breaks = await codeRuleBreaks({ base: dir, roots: [folder, join(dir, 'schemas')], files: walk(folder).filter(isCodeFile).map((p) => join(folder, p)) })
    if (breaks.length) {
      if (breaks.some((b) => !b.unreadable)) broken.add(use)
      found.push(...breaks.map((b) => `${b.file}: ${b.text}`))
      continue
    }
    const why = await notLoadable(file, use)
    if (why) found.push(`components/${use}/component.ts: ${why}`)
  }
  const [status, detail] = found.length
    ? (['fail', found.slice(0, 12).join('\n')] as const)
    : checked
      ? (['pass', 'Loads, imports only what a component may, and leaves the network, files and process.env to its ports.'] as const)
      : (['not run', 'There is no component code to check.'] as const)
  return { line: { name: 'Code rules', status, detail }, broken }
}

const NOT_RUN = 'The code breaks a code rule, so it was not loaded or run.'

/** A figure for the whole build, only when every call to the provider reported it. */
function totalUsage(rec: BuildRecord): Usage | undefined {
  const attempts: { usage?: Usage }[] = [...(rec.extraCases ?? []).filter((x) => x.asked), ...(rec.attempts ?? [])]
  const out: Usage = {}
  for (const k of ['tokensIn', 'tokensOut', 'costUsd'] as const) {
    if (attempts.every((a) => a.usage?.[k] !== undefined)) out[k] = attempts.reduce((sum, a) => sum + a.usage![k]!, 0)
  }
  return Object.keys(out).length ? out : undefined
}

// ---- Repair after failed checks -----------------------------------------------------------------------------

const casesIn = (file: string) => casesOfText(textOf(file))

/**
 * The test cases a machine can check, and the real cases saved from runs, must survive the build: checks that pass
 * because a test was changed or removed prove nothing. `before` is the cases.yaml the code writer started from.
 * Returns what was lost, or undefined.
 */
function lostCases(clientDir: string, sandbox: string, use: string, before: string | undefined): string | undefined {
  const dir = `components/${use}`
  const after = casesIn(casesPath(sandbox, use))
  const lost = casesOfText(before).filter(
    (c) => (c.refused === true || (typeof c.expect === 'object' && c.expect !== null)) && c.input !== undefined && !/<\w+>/.test(JSON.stringify(c.input))
      && !after.some((a) => isDeepStrictEqual(a.input, c.input) && isDeepStrictEqual(a.expect, c.expect) && a.refused === c.refused),
  )
  if (lost.length) return `These test cases were changed or removed from tests/cases.yaml: ${lost.map((c) => c.name ?? 'case').join(', ')}. They were put back. Keep them as they are.`
  if (existsSync(join(clientDir, dir, RECORDED_CASES)) && !existsSync(join(sandbox, dir, RECORDED_CASES))) return `${RECORDED_CASES} was removed.`
  return undefined
}

/**
 * Puts back, from the client folder, files the provider may not change (one the client folder does not have is removed):
 * the saved real cases before every check, and before a repair every stray file too. A provider cannot delete a file,
 * so without that one stray file would fail every later attempt. The earlier attempt's checks still record it.
 */
function putBack(clientDir: string, sandbox: string, paths: string[]) {
  for (const p of paths) {
    const from = join(clientDir, p)
    const to = join(sandbox, p)
    if (!existsSync(from)) rmSync(to, { force: true })
    else {
      mkdirSync(dirname(to), { recursive: true })
      cpSync(from, to, KEEP_PATHS)
    }
  }
}

/** The files of the built boxes that the client folder now has differently from `startedFrom`, new and removed ones too. */
function changedSince(clientDir: string, startedFrom: Record<string, string>, changes: FileChange[]): string[] {
  const touched = [...Object.keys(startedFrom), ...changes.filter((c) => c.allowed).map((c) => c.path)]
  const boxes = new Set(touched.map(componentOf).filter((u): u is string => !!u))
  const now = [...boxes].flatMap((use) => walk(join(clientDir, 'components', use)).map((p) => `components/${use}/${p}`))
  return [...new Set([...Object.keys(startedFrom), ...now])].filter((p) => hashOf(join(clientDir, p)) !== startedFrom[p]).sort()
}

/** For the first prompt: an API provider sees nothing of the working copy but what is written in the prompt. */
function casesSection(before: Map<string, string | undefined>): string {
  const blocks = [...before].filter(([, text]) => casesOfText(text).length).flatMap(([use, text]) => [`### components/${use}/tests/cases.yaml`, '```yaml', text!.slice(0, 20_000), '```'])
  if (!blocks.length) return ''
  return ['', '', '## Test cases your code must pass', 'A case with "refused: true" passes when the contract rejects the input or run throws an Error with a plain message. A crash such as a TypeError does not count.', ...blocks].join('\n')
}

/**
 * The prompt of a repair. It stands on its own: a build is one call with no memory, and an API provider sees nothing
 * of the working copy but what is written here.
 */
function repairPrompt(task: string, sandbox: string, boxes: { use: string }[], changes: FileChange[], failed: CheckLine[], restored: string[]): string {
  const own = boxes.flatMap((b) => ['contract.ts', 'component.ts', 'tests/cases.yaml'].map((f) => `components/${b.use}/${f}`))
  const files = [...new Set([...own, ...changes.filter((c) => c.allowed).map((c) => c.path)])].filter((p) => existsSync(join(sandbox, p)))
  return [
    task,
    '',
    '## The checks failed',
    'You already built this in this folder. Fix your code so that every check below passes. Fix the code, not the tests: do not change or remove a test case that already exists, and change only files of the boxes listed above.',
    '',
    ...failed.map((c) => `- ${c.name}: ${c.detail.slice(0, 2000)}`),
    '',
    ...(restored.length ? [`These files were put back to how they were before the build. Leave them like that: ${restored.join(', ')}`, ''] : []),
    '## Your files as they are now',
    ...files.flatMap((p) => [`### ${p}`, '```', readFileSync(join(sandbox, p), 'utf8').slice(0, 30_000), '```', '']),
    'Fix every failed check now.',
  ].join('\n')
}

// ---- The build manager --------------------------------------------------------------------------------------

export class BuildManager {
  private running = new Map<string, Promise<void>>()
  constructor(private env: BuildEnv) {
    mkdirSync(join(env.dataDir, 'builds'), { recursive: true })
  }
  private file(id: string) {
    return join(this.env.dataDir, 'builds', id + '.json')
  }
  private save(r: BuildRecord) {
    writeFileSync(this.file(r.id) + '.tmp', JSON.stringify(r, null, 2) + '\n')
    renameSync(this.file(r.id) + '.tmp', this.file(r.id))
  }
  get(id: string): BuildRecord | undefined {
    // the id names a file of this workspace's builds: anything that could be a path is no id
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined
    return existsSync(this.file(id)) ? this.asNow(JSON.parse(readFileSync(this.file(id), 'utf8')) as BuildRecord) : undefined
  }
  /** A build the program was closed in the middle of is not running any more, whatever its record says, so a new one can be started. */
  private asNow(r: BuildRecord): BuildRecord {
    return r.status === 'running' && !this.running.has(r.id) ? { ...r, status: 'failed', error: 'The program was closed before this was finished. Start it again.' } : r
  }
  list(client?: string): BuildRecord[] {
    const dir = join(this.env.dataDir, 'builds')
    return readdirSync(dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => this.asNow(JSON.parse(readFileSync(join(dir, n), 'utf8')) as BuildRecord))
      .filter((r) => !client || r.client === client)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }
  /** Resolves when a build has finished. For tests and the scripted walk-through. */
  async idle() {
    await Promise.all([...this.running.values()])
  }

  /**
   * Starts a build for the boxes that need code. Returns at once; poll `get` for progress. When checks fail, the same
   * provider is asked to fix them, at most `repairs` more times.
   */
  start(client: string, boxIds: string[] | 'all', provider: AiProvider, o: { repairs?: number } = {}): BuildRecord {
    const repairs = o.repairs ?? DEFAULT_REPAIRS
    if (!Number.isInteger(repairs) || repairs < 0 || repairs > MAX_REPAIRS) throw new Error(`The number of extra attempts must be 0 to ${MAX_REPAIRS}.`)
    const ir = readClientIr(this.env.clientsDir, client)
    const needs = checkWorkflow(ir, this.env.registry).needsCode
    const wanted = boxIds === 'all' ? needs : needs.filter((n) => boxIds.includes(n.nodeId))
    if (!wanted.length) throw new Error(boxIds === 'all' ? 'No box needs code.' : 'None of those boxes needs code (or they were built already).')
    const id = `b${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
    const kindOf = (use: string) => ({ triggers: 'trigger', agents: 'agent', routes: 'route', decisions: 'decision', code: 'code', reviews: 'review', actions: 'action', flow: 'for-each' } as Record<string, string>)[use.split('/')[0]] ?? 'code'
    const boxes = wanted.map((w) => ({ id: w.nodeId, label: w.label ?? w.nodeId, use: w.use, purpose: undefined as string | undefined, kind: kindOf(w.use) }))
    let goal: string | undefined
    try {
      const spec = JSON.parse(readFileSync(join(this.env.clientsDir, clientSlug(client), 'spec.json'), 'utf8'))
      if (typeof spec.summary === 'string') goal = spec.summary.trim().slice(0, 1200)
      for (const b of boxes) b.purpose = spec.steps?.find((s: any) => s.id === b.id)?.purpose ?? spec.trigger?.description
    } catch {
      /* the spec is optional here */
    }
    const rec: BuildRecord = { id, client: clientSlug(client), boxes: boxes.map((b) => b.id), provider: provider.id, status: 'running', startedAt: new Date().toISOString(), changes: [], checks: [], repairs, attempts: [] }
    this.save(rec)
    const p = this.run(rec, boxes, provider, goal).catch((e) => {
      rec.status = 'failed'
      rec.error = (e as Error).message
      rec.finishedAt = new Date().toISOString()
      this.save(rec)
    })
    this.running.set(id, p.finally(() => this.running.delete(id)))
    return rec
  }

  private async run(rec: BuildRecord, boxes: { id: string; label: string; use: string; purpose?: string; kind: string }[], provider: AiProvider, goal?: string) {
    const clientDir = join(this.env.clientsDir, rec.client)
    const sandbox = prepareSandbox(this.env, rec.client, rec.id, boxes, goal)
    rec.sandbox = sandbox
    const allowed = boxes.map((b) => `components/${b.use}/`)
    // taken now, before anything is written in the working copy: it is still the client folder as it was
    rec.startedFrom = Object.fromEntries(allowed.flatMap((dir) => walk(join(sandbox, dir)).map((p) => [dir + p, hashOf(join(sandbox, dir, p))!])))
    this.save(rec)
    const task = readFileSync(join(sandbox, 'BUILD_TASK.md'), 'utf8')
    const tsconfig = readFileSync(join(sandbox, 'tsconfig.json'), 'utf8')
    // before any code is written, so the cases come from the contract and the rules and not from the code
    rec.extraCases = []
    for (const box of boxes) {
      rec.extraCases.push(await addExtraCases({ provider, sandbox, clientDir, box }))
      rec.usage = totalUsage(rec)
      this.save(rec)
    }
    const before = new Map(boxes.map((b) => [b.use, textOf(casesPath(sandbox, b.use))]))
    const needed = new Map<string, string[]>()
    for (const b of boxes) needed.set(b.use, neededSettings((await contractOf(sandbox, b.use))?.config))
    let prompt = task + casesSection(before) + '\n\nBuild every component listed above now.'
    for (let n = 1; ; n++) {
      const attempt: BuildAttempt = { n, startedAt: new Date().toISOString(), checks: [] }
      rec.attempts!.push(attempt)
      this.save(rec)
      try {
        const res = await provider.build({ cwd: sandbox, system: BUILD_SYSTEM, prompt })
        attempt.summary = rec.summary = res.text.trim().slice(0, 2000)
        attempt.usage = res.usage
        rec.usage = totalUsage(rec)
      } catch (e) {
        attempt.error = (e as Error).message
        attempt.usage = (e as ProviderError).usage
        rec.usage = totalUsage(rec)
        // nothing was built yet: the build failed. During a repair there is work to show, so it is checked again as it is
        if (n === 1) throw e
        rec.error = `The AI stopped with an error on attempt ${n}: ${attempt.error}`
      }
      // the type check's settings are ours, whatever the provider did to them
      writeFileSync(join(sandbox, 'tsconfig.json'), tsconfig)
      // the cases are put right before they are run, and before Accept could copy them
      const lost = new Map<string, string>()
      for (const b of boxes) {
        const why = lostCases(clientDir, sandbox, b.use, before.get(b.use))
        if (why) lost.set(b.use, why)
        const file = casesPath(sandbox, b.use)
        const keep = keptCases(before.get(b.use), textOf(file), b.use.split('/')[1])
        if (keep !== undefined && keep !== textOf(file)) {
          mkdirSync(dirname(file), { recursive: true })
          writeFileSync(file, keep)
        }
      }
      rec.changes = await diffSandbox(clientDir, sandbox, allowed)
      // the real cases are the client folder's: an edit stays in the changes above, but is not what the checks read
      putBack(clientDir, sandbox, boxes.map((b) => `components/${b.use}/${RECORDED_CASES}`))
      rec.checks = attempt.checks = await this.check(sandbox, boxes, rec.changes, n, lost, needed)
      attempt.finishedAt = new Date().toISOString()
      const failed = rec.checks.filter((c) => c.status === 'fail')
      if (attempt.error || !failed.length || n > rec.repairs!) break
      const restored = [
        ...rec.changes.filter((c) => !c.allowed).map((c) => c.path),
        ...[...lost.keys()].map((use) => `components/${use}/${RECORDED_CASES}`).filter((p) => existsSync(join(clientDir, p))),
      ]
      putBack(clientDir, sandbox, restored)
      prompt = repairPrompt(task, sandbox, boxes, rec.changes, failed, [...new Set([...restored, ...[...lost.keys()].map((use) => `components/${use}/tests/cases.yaml`)])])
    }
    rec.status = 'review'
    rec.finishedAt = new Date().toISOString()
    this.save(rec)
  }

  /** Everything that is checked, on the working copy as it is now. */
  private async check(sandbox: string, boxes: { label: string; use: string }[], changes: FileChange[], attempt: number, lost: Map<string, string>, needed: Map<string, string[]>): Promise<CheckLine[]> {
    const checks: CheckLine[] = []
    const blocked = changes.filter((c) => !c.allowed)
    if (blocked.length) checks.push({ name: 'Stayed inside the boxes', status: 'fail', detail: `These files are outside the boxes being built and will not be accepted: ${blocked.map((b) => b.path).join(', ')}` })
    else checks.push({ name: 'Stayed inside the boxes', status: 'pass', detail: 'Only files of the requested boxes changed.' })
    for (const b of boxes) {
      const f = join(sandbox, 'components', b.use, 'component.ts')
      if (!existsSync(f)) checks.push({ name: `${b.label}: component.ts`, status: 'fail', detail: 'The provider did not write component.ts.' })
      const why = lost.get(b.use)
      if (why) checks.push({ name: `${b.label}: kept its test cases`, status: 'fail', detail: why })
    }
    checks.push(await typeCheck(this.env, sandbox))
    // A loaded module stays in memory under its path, so a file that component.ts imports would be checked as an earlier
    // attempt left it. A repair therefore runs its cases from a new copy.
    const at = attempt === 1 ? sandbox : `${sandbox}-check${attempt}`
    const here = (l: CheckLine) => ({ ...l, detail: l.detail.split(basename(at)).join(basename(sandbox)) })
    try {
      if (at !== sandbox) cpSync(sandbox, at, { recursive: true, ...KEEP_PATHS })
      // before any of the new code runs
      const rules = await codeRules(at, boxes)
      checks.push(here(rules.line))
      for (const b of boxes) {
        const f = join(at, 'components', b.use, 'component.ts')
        const casesFile = join(at, 'components', b.use, 'tests', 'cases.yaml')
        if (!existsSync(f)) {
          checks.push(...unrun(casesFile, b.label, 'There is no component.ts to run.'))
          continue
        }
        if (rules.broken.has(b.use)) {
          checks.push({ name: `${b.label}: test cases`, status: 'not run', detail: NOT_RUN }, ...unrun(casesFile, b.label, NOT_RUN))
          continue
        }
        try {
          const lines = await runComponentCases(f, casesFile, b.label, needed.get(b.use))
          checks.push(...lines.map(here))
        } catch (e) {
          checks.push({ name: `${b.label}: test cases`, status: 'fail', detail: `The test cases could not be run: ${(e as Error).message}` })
        }
      }
    } finally {
      if (at !== sandbox) rmSync(at, { recursive: true, force: true })
    }
    return checks
  }

  /**
   * Copies the allowed files from the working copy into the client folder. Nothing is committed or pushed.
   * A build with a failed check needs a reason, which stays on the record. A check that did not run is not a failure.
   * Nothing is copied, reason or not, when any file of a built box was changed, added or removed in the client folder
   * since the build started: what was checked is no longer what would be there.
   */
  accept(id: string, o: { reason?: string; by?: string } = {}): BuildRecord {
    const rec = this.get(id)
    if (!rec) throw new Error('build not found')
    if (rec.status !== 'review') throw new Error(`This build is ${rec.status}, so it cannot be accepted.`)
    if (!rec.sandbox || !existsSync(rec.sandbox)) throw new Error('The working copy is gone. Build again.')
    const edited = rec.startedFrom ? changedSince(join(this.env.clientsDir, rec.client), rec.startedFrom, rec.changes) : []
    if (edited.length) throw new Error(`These files changed in the client folder after this build started, so it was not checked against them: ${edited.join(', ')}. Reject this build and build again, or put them back as they were.`)
    const failed = rec.checks.filter((c) => c.status === 'fail')
    if (failed.length) {
      const reason = o.reason?.trim()
      if (!reason) throw new Error(`This build has failed checks (${failed.map((c) => c.name).join(', ')}). Give a reason to accept it anyway, or reject it.`)
      rec.override = { reason, failed, at: new Date().toISOString(), ...(o.by ? { by: o.by } : {}) }
    }
    const accepted: string[] = []
    for (const c of rec.changes) {
      if (!c.allowed) continue
      accepted.push(c.path)
      const to = join(this.env.clientsDir, rec.client, c.path)
      mkdirSync(dirname(to), { recursive: true })
      cpSync(join(rec.sandbox, c.path), to, KEEP_PATHS)
    }
    rmSync(rec.sandbox, { recursive: true, force: true })
    // the accepted code, its contract and its cases are frozen from here on
    freezeComponents(join(this.env.clientsDir, rec.client), accepted.map(componentOf).filter((u): u is string => !!u), { build: rec.id })
    rec.status = 'accepted'
    rec.accepted = accepted
    rec.sandbox = undefined
    this.save(rec)
    return rec
  }

  /**
   * The Code tab's Save: writes the component's file in the client folder, then checks it in a throwaway copy (type check,
   * the component's own test cases) and returns the diff against what was there before. Nothing is committed or pushed.
   * The new code stays in the folder even when a check fails, so the owner can fix it; `before` lets the screen offer a revert.
   */
  async saveCode(client: string, use: string, content: string): Promise<{ file: string; before: string; changed: boolean; diff: string; checks: CheckLine[] }> {
    if (!/^[a-z]+(-[a-z]+)*\/[a-z0-9]+(-[a-z0-9]+)*$/.test(use)) throw new Error('That is not a component name.')
    if (!content.trim()) throw new Error('The file would be empty.')
    if (content.length > 200_000) throw new Error('The file is over 200 KB. Split it into smaller files.')
    const slug = clientSlug(client)
    const rel = `components/${use}/component.ts`
    const file = join(this.env.clientsDir, slug, rel)
    if (!existsSync(file)) throw new Error('This component has no code in the client folder yet. Use Build it first.')
    const before = readFileSync(file, 'utf8')
    const text = content.endsWith(String.fromCharCode(10)) ? content : content + String.fromCharCode(10)
    writeFileSync(file + '.tmp', text)
    renameSync(file + '.tmp', file)
    refreezeCode(join(this.env.clientsDir, slug), use)
    const diff = before === text ? '' : await unifiedDiff(before, text, rel)
    const sandbox = prepareSandbox(this.env, slug, `save-${Date.now().toString(36)}`, [])
    try {
      const checks: CheckLine[] = [await typeCheck(this.env, sandbox)]
      const rules = await codeRules(sandbox, [{ use }])
      checks.push(rules.line)
      if (rules.broken.has(use)) checks.push({ name: `${use}: test cases`, status: 'not run', detail: NOT_RUN })
      else checks.push(...(await runComponentCases(join(sandbox, rel), join(sandbox, 'components', use, 'tests', 'cases.yaml'), use)))
      return { file: `clients/${slug}/${rel}`, before, changed: before !== text, diff, checks }
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  }

  reject(id: string): BuildRecord {
    const rec = this.get(id)
    if (!rec) throw new Error('build not found')
    if (rec.sandbox) rmSync(rec.sandbox, { recursive: true, force: true })
    rec.status = 'rejected'
    rec.sandbox = undefined
    this.save(rec)
    return rec
  }
}
