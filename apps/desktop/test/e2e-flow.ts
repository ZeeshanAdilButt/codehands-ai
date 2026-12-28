import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

/**
 * One walk through the desktop app's work, over HTTP, as the shell would see it: sign in with the launch secret, create a
 * project, run an interview with a scripted model, generate files into the project, Build it with a stand-in Claude Code,
 * Accept, commit only the accepted files, deploy and run. It never calls a real model or a real outside system.
 * Used by the desktop test (dev server) and by `scripts/verify-packaged.mjs` (the packaged exe).
 */
export type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>

export interface FlowOptions {
  /** How requests reach the server: over HTTP with a bearer token (dev server), or from inside the app window (packaged app). */
  call: Call
  /** Where the new project folder goes. */
  location: string
  /** Names the project and its git identity. */
  project: string
  identity: { name: string; email: string }
  log?: (m: string) => void
  /** Environment for the git calls the flow makes to check results (a clean config in tests). */
  gitEnv?: NodeJS.ProcessEnv
}

export interface FlowResult {
  root: string
  buildChecks: { name: string; status: string }[]
  accepted: string[]
  commitFiles: string[]
  runStatus: string
  firstCommitSubject: string
  clientDir: string
}

const T = 'demo-shop'

export async function runFlow(o: FlowOptions): Promise<FlowResult> {
  const log = o.log ?? (() => {})
  const call = o.call
  const ok = <A>(r: { status: number; body: A }, want: number | number[], what: string) => {
    const w = Array.isArray(want) ? want : [want]
    if (!w.includes(r.status)) throw new Error(`${what}: expected ${w.join(' or ')} but got ${r.status}: ${JSON.stringify(r.body).slice(0, 400)}`)
    return r.body
  }
  const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, env: o.gitEnv ?? process.env, encoding: 'utf8' }).trim()

  // 1. signed in as the owner without a password page
  const me = ok(await call('GET', '/v1/auth/me'), 200, 'who am I') as { user: { email: string } }
  if (me.user.email !== 'owner@codehands.local') throw new Error(`signed in as ${me.user.email}`)
  log('signed in as the owner')

  // 2. no project yet: the builder says so
  const about = ok(await call('GET', '/api/about'), 200, 'about') as { desktop: boolean; project: unknown }
  if (!about.desktop) throw new Error('desktop mode is not on')
  const early = await call('GET', '/api/clients')
  if (early.status !== 409 && about.project === null) throw new Error(`/api/clients without a project should be 409, got ${early.status}`)

  // 3. a new project: folder, scaffold, git init, first commit as the owner
  let root: string
  const cur = ok(await call('GET', '/api/projects'), 200, 'projects') as { current: { root: string } | null }
  if (cur.current) root = cur.current.root
  else {
    const made = ok(await call('POST', '/api/projects', { name: o.project, location: o.location, identity: o.identity }), 201, 'create project') as { project: { root: string }; status: { branch: string; clean: boolean } }
    root = made.project.root
    if (made.status.branch !== 'main' || !made.status.clean) throw new Error('the new project is not a clean repository on main')
  }
  const first = git(root, 'log', '--reverse', '--pretty=%an <%ae>|%s', '-1')
  log(`project ${root}: ${first}`)
  for (const f of ['CLAUDE.md', 'README.md', '.gitignore', 'jiffy.project.json', 'tsconfig.json', 'clients/.gitkeep', '.jiffy/sdk/node_modules/zod/package.json']) if (!existsSync(join(root, f))) throw new Error(`scaffold file missing: ${f}`)
  if (git(root, 'log', '-1', '--pretty=%B').match(/co-authored|claude|anthropic|generated with/i)) throw new Error('the first commit carries an AI mention')

  // 4. an interview with the scripted model generates files into the project
  const iv = ok(await call('POST', '/api/interviews', { client: 'Demo Orders', provider: 'scripted', text: 'Orders come by email.', blueprint: 'none' }), 200, 'interview') as { interview: { id: string } }
  const id = iv.interview.id
  ok(await call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q1', text: 'An ERP we read, and write orders to' }, { questionId: 'q2', text: 'Safe when all products exist and the total is under 10000' }] }), 200, 'turn 2')
  ok(await call('POST', `/api/interviews/${id}/turn`, { provider: 'scripted', answers: [{ questionId: 'q3', text: 'Stop and retry' }] }), 200, 'turn 3')
  const gen = ok(await call('POST', `/api/interviews/${id}/generate`), 200, 'generate') as { check: { ok: boolean; needsCode: { nodeId: string }[] }; report: { dir: string } }
  const clientDir = join(root, 'clients', T, 'demo-orders')
  if (!existsSync(join(clientDir, 'workflow.yaml'))) throw new Error(`generate did not write into the project: ${clientDir}`)
  if (!gen.check.ok || gen.check.needsCode.map((n) => n.nodeId).join() !== 'summary') throw new Error('the generated workflow does not check as expected')
  log('interview generated files into the project')

  // 5. Build it with the stand-in Claude Code: a diff and checks, nothing written before Accept
  const b = ok(await call('POST', '/api/clients/demo-orders/builds', { provider: 'claude-cli', boxes: 'all' }), 202, 'build') as { id: string }
  let rec: any
  for (let i = 0; i < 240; i++) {
    rec = ok(await call('GET', `/api/builds/${b.id}`), 200, 'build status')
    if (rec.status !== 'running') break
    await new Promise((r) => setTimeout(r, 500))
  }
  if (rec.status !== 'review') throw new Error(`the build ended as ${rec.status}: ${rec.error ?? JSON.stringify(rec.checks)}`)
  if (!rec.changes?.length || !rec.changes[0].diff) throw new Error('the build has no diff')
  const buildChecks = rec.checks.map((c: any) => ({ name: c.name as string, status: c.status as string }))
  const failed = buildChecks.filter((c: { status: string }) => c.status === 'fail')
  if (failed.length) throw new Error('build checks failed: ' + JSON.stringify(rec.checks.filter((c: { status: string }) => c.status === 'fail')).slice(0, 1200))
  if (!buildChecks.some((c: { name: string; status: string }) => c.name === 'Type check' && c.status === 'pass')) throw new Error('the type check did not pass: ' + JSON.stringify(buildChecks))
  if (existsSync(join(clientDir, 'components', 'code', 'summarise-order', 'component.ts'))) throw new Error('a build wrote into the project before Accept')
  const acc = ok(await call('POST', `/api/builds/${b.id}/accept`), 200, 'accept') as { build: { accepted: string[] } }
  if (!existsSync(join(clientDir, 'components', 'code', 'summarise-order', 'component.ts'))) throw new Error('Accept did not write the component into the project')
  log('build accepted, component written into the project')

  // 6. Commit these changes: only the accepted files, under the owner's identity, no trailer
  const before = git(root, 'rev-list', '--count', 'HEAD')
  const files = acc.build.accepted.map((p) => `clients/${T}/demo-orders/${p}`)
  const commit = ok(await call('POST', '/api/projects/current/commit', { message: 'Add the order summary box', files, identity: o.identity }), 201, 'commit') as { commit: { files: string[] } }
  if (Number(git(root, 'rev-list', '--count', 'HEAD')) !== Number(before) + 1) throw new Error('the commit button did not make one commit')
  const author = git(root, 'log', '-1', '--pretty=%an <%ae>')
  if (author !== `${o.identity.name} <${o.identity.email}>`) throw new Error(`wrong author: ${author}`)
  if (git(root, 'show', '--name-only', '--pretty=', 'HEAD').split('\n').join('|') !== files.join('|')) throw new Error('the commit holds more than the accepted files')
  if (/co-authored|claude|anthropic/i.test(git(root, 'log', '-1', '--pretty=%B'))) throw new Error('the commit carries an AI mention')
  if (!git(root, 'status', '--porcelain').includes('workflow.yaml')) throw new Error('the other generated files should still be uncommitted')
  log('commit made for the accepted files only')

  // 7. deploy and run from the project files
  ok(await call('POST', '/api/clients/demo-orders/deploy'), 201, 'deploy')
  const samples = ok(await call('GET', '/api/clients/demo-orders/samples'), 200, 'samples') as { input: unknown }[]
  const run = ok(await call('POST', '/api/clients/demo-orders/run', { input: samples[0].input }), 202, 'run') as { runId: string }
  let runStatus = ''
  for (let i = 0; i < 240; i++) {
    const r = ok(await call('GET', `/v1/runs/${run.runId}`), 200, 'run status') as { run: { status: string; error: string | null } }
    runStatus = r.run.status
    if (['finished', 'failed', 'cancelled'].includes(runStatus)) break
    await new Promise((res) => setTimeout(res, 500))
  }
  if (runStatus !== 'finished') throw new Error(`the sample run ended as ${runStatus}`)
  log('sample run finished')

  return { root, buildChecks, accepted: files, commitFiles: commit.commit.files, runStatus, firstCommitSubject: first, clientDir }
}

export const readText = (f: string) => readFileSync(f, 'utf8')

// ---- A project box runs apart from the server ------------------------------------------------------------------------------

/** A box that says whether it can see what only the server process should. It reports present or absent, never a value. */
const PROBE_BOX = (names: string[]) => `import { defineComponent } from '@ap/core'
import { z } from 'zod'

export default defineComponent({
  kind: 'code', name: 'code/env-probe', config: z.object({}), input: z.object({ subject: z.string() }), output: z.object({ server: z.string() }),
  async run() {
    const env = (process as any).env
    return { server: ${JSON.stringify(names)}.some((k: string) => env[k]) ? 'present' : 'absent' }
  },
})
`
const PROBE_WORKFLOW = `workflow: box-probe
nodes:
  start: { use: triggers/email }
  probe: { use: code/env-probe, in: { subject: $.trigger.subject } }
edges:
  - start -> probe
`

/**
 * Writes a box of the project's own into a new project, deploys and runs it. `ran` says the box finished; `server`
 * is what it saw of the variables named in `secrets` (the desktop's launch secret, and one the caller adds).
 */
export async function runBoxProbeFlow(o: Pick<FlowOptions, 'call' | 'location' | 'project' | 'identity'> & { secrets: string[] }) {
  const must = (r: { status: number; body: any }, what: string) => {
    if (r.status >= 300) throw new Error(`${what}: ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`)
    return r.body
  }
  const made = must(await o.call('POST', '/api/projects', { name: o.project, location: o.location, identity: o.identity }), 'create project')
  const dir = join(made.project.root, 'clients', T, 'box-probe')
  mkdirSync(join(dir, 'components', 'code', 'env-probe'), { recursive: true })
  writeFileSync(join(dir, 'workflow.yaml'), PROBE_WORKFLOW)
  writeFileSync(join(dir, 'components', 'code', 'env-probe', 'component.ts'), PROBE_BOX(o.secrets))
  must(await o.call('POST', '/api/clients/box-probe/deploy'), 'deploy')
  const { runId } = must(await o.call('POST', '/api/clients/box-probe/run', { input: { messageId: 'probe-1', from: 'probe@example.test', subject: 'probe', body: 'probe' } }), 'run')
  for (let i = 0; i < 240; i++) {
    const r = must(await o.call('GET', `/v1/runs/${runId}`), 'run status')
    if (['finished', 'failed', 'cancelled'].includes(r.run.status)) {
      const server = r.nodes.find((n: { nodeId: string }) => n.nodeId === 'probe')?.output?.server as string | undefined
      return { ran: r.run.status === 'finished', server, detail: `${r.run.status} ${r.run.error ?? ''}`.trim() }
    }
    await new Promise((res) => setTimeout(res, 500))
  }
  throw new Error('the run of the probe box did not end')
}

// ---- The blueprint flow: a test run of a workflow, from an empty data folder to a finished run ----------------------------------

/** What a model would answer when an interview starts from the order intake blueprint: nothing to change, nothing left to ask. */
export const BLUEPRINT_REPLY = {
  say: 'I started from the order intake blueprint. It fits what you described, so I changed nothing.',
  spec_patch: {},
  checklist: Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known', note: 'taken from the blueprint' }])),
  questions: [],
  ready: true,
}

/** How the flow looks at the page and presses its buttons. The packaged app drives its real window; without one the flow calls the same routes. */
export interface Ui {
  open(hash: string): Promise<void>
  /** True when the selector shows up within the time. */
  waitFor(selector: string, ms?: number): Promise<boolean>
  click(selector: string): Promise<void>
  text(selector?: string): Promise<string>
  /** Chooses the option whose text matches. */
  select(selector: string, match: RegExp): Promise<void>
}

export interface TestRunFlowOptions {
  call: Call
  location: string
  project: string
  identity: { name: string; email: string }
  ui?: Ui
  /** A client folder to copy as the "Northwind" case (made from the blueprint, with no sample cases). Without it the flow empties a folder of its own to the same state. */
  northwind?: string
  log?: (m: string) => void
}

export interface TestRunFlowResult {
  root: string
  casesGenerated: number
  fixturesGenerated: number
  firstResult: string
  waitResult: string
  runsFinished: number
  northwindBefore: { samples: number; canAdd: boolean }
  northwindAdded: number
  northwindResult: string
  northwindSourceUntouched: boolean
  /** How the order in a PDF ended. The packaged app has its own copy of the PDF reader, so only a run there shows that it works. */
  pdfResult: string
}

const hashOf = (dir: string): string => {
  const h = createHash('sha256')
  const walk = (d: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else h.update(p.slice(dir.length) + readFileSync(p))
    }
  }
  walk(dir)
  return h.digest('hex')
}

export async function runTestRunFlow(o: TestRunFlowOptions): Promise<TestRunFlowResult> {
  const log = o.log ?? (() => {})
  const call = o.call
  const ok = <A>(r: { status: number; body: A }, want: number | number[], what: string) => {
    const w = Array.isArray(want) ? want : [want]
    if (!w.includes(r.status)) throw new Error(`${what}: expected ${w.join(' or ')} but got ${r.status}: ${JSON.stringify(r.body).slice(0, 400)}`)
    return r.body
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
  const jsonIn = (dir: string) => readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith('.json')).length
  const casesIn = (dir: string): number => {
    const f = join(dir, 'tests', 'cases.yaml')
    if (!existsSync(f)) return 0
    return (readFileSync(f, 'utf8').match(/^ {2}- name:/gm) ?? []).length
  }

  /** Press Run a test on the workflow page (or call the same route without a window) and return the words of the result. */
  const press = async (pick?: RegExp): Promise<string> => {
    if (o.ui) {
      const ui = o.ui
      await ui.open('/workflow/order-intake?tab=tests')
      if (!(await ui.waitFor('[role="tablist"]', 60_000))) throw new Error('the workflow tabs did not load')
      await ui.click('[role="tab"]:nth-child(5)') // Tests moved from the old workflow page into its Tests tab.
      if (!(await ui.waitFor('#run-test [data-testid=run-a-test]', 60_000))) throw new Error(`the workflow page has no Run a test button: ${(await ui.text()).replace(/\s+/g, ' ').slice(0, 300)}`)
      if (pick) await ui.select('#run-test select', pick)
      await ui.click('#run-test [data-testid=run-a-test]')
      await sleep(600)
      if (!(await ui.waitFor('#run-test .result-panel, #run-test .notice.warn, #run-test .notice.bad', 90_000))) throw new Error('pressing Run a test showed nothing within 90 s')
      // a notice about an older draft stands there before the run ends
      for (let i = 0; i < 300 && /Running the sample/.test(await ui.text('#run-test')); i++) await sleep(300)
      const t = (await ui.text('#run-test')).replace(/\s+/g, ' ')
      if (/did not start|Something went wrong/.test(t)) throw new Error(`Run a test did not run: ${t.slice(0, 300)}`)
      return t
    }
    const list = ok(await call('GET', '/api/workflows/order-intake/samples'), 200, 'samples') as { samples: { id: string; label: string }[] }
    const s = pick ? list.samples.find((x) => pick.test(x.label)) : list.samples[0]
    if (!s) throw new Error('no sample to run')
    const r = ok(await call('POST', '/api/workflows/order-intake/test-run', { sample: s.id }), 202, 'test run') as { runId: string; deployedNow: boolean }
    for (let i = 0; i < 180; i++) {
      const out = ok(await call('GET', `/api/runs/${r.runId}/outcome`), 200, 'outcome') as { kind: string; headline: string }
      if (out.kind !== 'running') return `${out.kind === 'finished' ? 'Finished' : out.kind === 'waiting' ? 'Waiting for a person' : out.kind} ${out.headline}${r.deployedNow ? ' deployed one' : ''}`
      await sleep(500)
    }
    throw new Error('the test run never ended')
  }
  const runsFinished = async () => {
    const runs = ok(await call('GET', '/v1/runs?workflow=order-intake&limit=50'), 200, 'runs') as { status: string }[]
    return runs.filter((r) => r.status === 'finished').length
  }

  // 1. a project from nothing
  const cur = ok(await call('GET', '/api/projects'), 200, 'projects') as { current: { root: string } | null }
  let root: string
  if (cur.current) root = cur.current.root
  else root = (ok(await call('POST', '/api/projects', { name: o.project, location: o.location, identity: o.identity }), 201, 'create project') as { project: { root: string } }).project.root
  log(`project ${root}`)

  // 2. an Ask AI interview that starts from the order intake blueprint, and the files it generates
  const iv = ok(await call('POST', '/api/interviews', { client: 'Northwind Test', provider: 'scripted', text: 'Customers email us purchase orders and we put them in our ERP.', blueprint: 'order-intake' }), 200, 'interview') as { interview: { id: string; blueprint?: { name: string } } }
  if (iv.interview.blueprint?.name !== 'order-intake') throw new Error('the interview did not start from the order intake blueprint')
  const gen = ok(await call('POST', `/api/interviews/${iv.interview.id}/generate`), 200, 'generate') as { check: { ok: boolean; needsCode: unknown[] } }
  if (!gen.check.ok || gen.check.needsCode.length) throw new Error('the generated workflow does not check: ' + JSON.stringify(gen.check).slice(0, 600))
  const dir = join(root, 'clients', T, 'northwind-test')
  const casesGenerated = casesIn(dir)
  const fixturesGenerated = existsSync(join(dir, 'fixtures')) ? jsonIn(join(dir, 'fixtures')) : 0
  if (casesGenerated !== 10) throw new Error(`the generated folder has ${casesGenerated} test cases, expected the blueprint's 10`)
  if (fixturesGenerated !== 9) throw new Error(`the generated folder has ${fixturesGenerated} fixtures, expected 9`)
  log(`generated: ${casesGenerated} cases, ${fixturesGenerated} fixtures`)

  // 3. the workflow page: Run a test (it deploys a draft first) and a finished run in Runs
  const firstResult = await press(/clean order/)
  if (!/Finished/.test(firstResult)) throw new Error(`the clean order did not finish: ${firstResult.slice(-450)}`)
  if (!/deployed one|no draft, so Code Hands AI deployed/.test(firstResult)) throw new Error(`the test did not say it deployed a draft first: ${firstResult.slice(-450)}`)
  const waitResult = await press(/unknown product goes/)
  if (!/Waiting for a person/.test(waitResult)) throw new Error(`the unknown product should wait for a person: ${waitResult.slice(-450)}`)
  if (o.ui) {
    await o.ui.open('/runs')
    let seen = false
    for (let i = 0; i < 40 && !seen; i++) {
      // the list itself, not the menu beside it: it calls the workflow by the name of its folder
      const t = await o.ui.text('main')
      seen = /northwind-test/.test(t) && /Finished \([1-9]/.test(t)
      if (!seen) await sleep(500)
    }
    if (!seen) throw new Error(`the Runs screen does not show a finished northwind-test run: ${(await o.ui.text('main')).replace(/\s+/g, ' ').slice(0, 300)}`)
  }
  const finished = await runsFinished()
  if (finished < 1) throw new Error('Runs has no finished run of order-intake')
  log(`a clean order finished, the unknown product waits, ${finished} finished run(s) in Runs`)

  // 4. the Northwind case: a folder from the blueprint that has no sample cases. Add them with the new action, then run a test.
  const nw = join(root, 'clients', T, 'northwind-copy')
  let sourceHash = ''
  rmSync(dir, { recursive: true, force: true })
  if (o.northwind) {
    sourceHash = hashOf(o.northwind)
    cpSync(o.northwind, nw, { recursive: true })
  } else {
    // no copy of the owner's folder here: make the same state, a blueprint folder whose cases are empty and with no fixtures
    const iv2 = ok(await call('POST', '/api/interviews', { client: 'Northwind Copy', provider: 'scripted', text: 'Customers email us purchase orders.', blueprint: 'order-intake' }), 200, 'interview 2') as { interview: { id: string } }
    ok(await call('POST', `/api/interviews/${iv2.interview.id}/generate`), 200, 'generate 2')
    writeFileSync(join(nw, 'tests', 'cases.yaml'), 'workflow: order-intake\ncases: []\n')
    rmSync(join(nw, 'fixtures'), { recursive: true, force: true })
  }
  const before = ok(await call('GET', '/api/workflows/order-intake/samples'), 200, 'samples before') as { samples: unknown[]; canAddSamples: boolean }
  if (before.samples.length !== 0 || !before.canAddSamples) throw new Error(`the Northwind folder should have no samples and offer to add them: ${JSON.stringify(before)}`)
  let northwindAdded = 0
  if (o.ui) {
    const ui = o.ui
    await ui.open('/workflow/order-intake?tab=tests')
    if (!(await ui.waitFor('[role="tablist"]', 60_000))) throw new Error('the workflow tabs did not load')
    await ui.click('[role="tab"]:nth-child(5)')
    if (!(await ui.waitFor('#run-test .empty button', 60_000))) throw new Error('no Add button on the Northwind workflow page')
    const card = (await ui.text('#run-test')).replace(/\s+/g, ' ')
    if (!/Add the blueprint.s sample cases/.test(card)) throw new Error(`the empty card does not offer the fix: ${card.slice(0, 300)}`)
    await ui.click('#run-test .empty button')
    for (let i = 0; i < 100 && casesIn(nw) < 10; i++) await sleep(300)
  } else {
    const r = ok(await call('POST', '/api/clients/northwind-copy/add-samples'), 200, 'add samples') as { added: string[] }
    northwindAdded = r.added.length
  }
  const after = casesIn(nw)
  if (after !== 10) throw new Error(`Add sample cases left ${after} cases in the Northwind folder, expected 10`)
  northwindAdded = northwindAdded || after
  if (!existsSync(join(nw, 'fixtures')) || jsonIn(join(nw, 'fixtures')) !== 9) throw new Error('Add sample cases did not write the fixtures')
  const northwindResult = await press(/clean order/)
  if (!/Finished/.test(northwindResult)) throw new Error(`the Northwind clean order did not finish: ${northwindResult.slice(-450)}`)
  const second = ok(await call('POST', '/api/clients/northwind-copy/add-samples'), 200, 'add samples again') as { added: string[] }
  if (second.added.length) throw new Error('Add sample cases is not idempotent')
  const untouched = !o.northwind || hashOf(o.northwind) === sourceHash
  if (!untouched) throw new Error('the original Northwind folder was changed')
  log('Northwind copy: samples added, a clean order finished')

  // 5. an order that comes as a PDF
  const iv3 = ok(await call('POST', '/api/interviews', { client: 'Pdf Orders', provider: 'scripted', text: 'Customers email us purchase orders.', blueprint: 'nordline-intake' }), 200, 'interview 3') as { interview: { id: string } }
  ok(await call('POST', `/api/interviews/${iv3.interview.id}/generate`), 200, 'generate 3')
  const pdfs = ok(await call('GET', '/api/workflows/nordline-intake/samples'), 200, 'PDF samples') as { samples: { id: string; label: string }[] }
  const pdf = pdfs.samples.find((x) => /a PDF that writes/.test(x.label))
  if (!pdf) throw new Error('the Nordline blueprint has no PDF sample')
  const pdfRun = ok(await call('POST', '/api/workflows/nordline-intake/test-run', { sample: pdf.id }), 202, 'PDF test run') as { runId: string }
  let pdfResult = 'running'
  for (let i = 0; i < 180 && pdfResult === 'running'; i++) {
    const out = ok(await call('GET', `/api/runs/${pdfRun.runId}/outcome`), 200, 'PDF outcome') as { kind: string; headline: string }
    pdfResult = out.kind === 'running' ? 'running' : `${out.kind}: ${out.headline}`
    if (pdfResult === 'running') await sleep(500)
  }
  log(`PDF order: ${pdfResult}`)
  return { root, casesGenerated, fixturesGenerated, firstResult, waitResult, runsFinished: await runsFinished(), northwindBefore: { samples: before.samples.length, canAdd: before.canAddSamples }, northwindAdded, northwindResult, northwindSourceUntouched: untouched, pdfResult }
}
