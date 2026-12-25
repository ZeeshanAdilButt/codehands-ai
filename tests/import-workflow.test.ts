import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { combinedFakeModel, createPlatform, exportWorkflow, importWorkflow, platformFor, runBlueprintCase, seedBlueprint, type Platform } from '@ap/control-api'
import { packCode } from '@ap/builder'
import { embeddedDatabaseUser } from '@ap/adapters'
import { packageHash, parseWorkflowPackage, type WorkflowPackage } from '@ap/core'
import { importFromFile } from '../apps/cli/src/import-workflow.ts'
import { blueprintComponents, blueprints } from '../blueprints/index.ts'
import invoiceMatching from '../blueprints/invoice-matching/index.ts'
import { removeDir, tempDir } from './tmp.ts'

/** A workflow made on one installation arrives on another as a draft: all of it or nothing. */
const T = 'acme'
const BOX = 'code/greet'
const YAML = `workflow: flow
nodes:
  start: { use: triggers/email }
  greet: { use: ${BOX}, in: { from: $.trigger.from } }
edges:
  - start -> greet
`
const FILES: Record<string, string> = {
  [`components/${BOX}/component.ts`]: `import { defineComponent } from '@ap/components'
import { z } from 'zod'
import { Out } from '../../../schemas/Out.js'
export default defineComponent({
  name: '${BOX}', kind: 'code', config: z.object({ end: z.string().default('.') }), input: z.object({ from: z.string() }), output: Out,
  prompts: ['flow.greet'], tools: ['table-insert'], connections: ['crm'],
  async run({ input, config, ctx }) {
    const p = await ctx.prompt('flow.greet', { from: input.from })
    const r = await ctx.tools.call('table-insert', { table: 'greeted', row: { mail: input.from } })
    return { said: p.text + config.end, first: r.inserted }
  },
})
`,
  'schemas/Out.ts': `import { z } from 'zod'\nexport const Out = z.object({ said: z.string(), first: z.boolean() })\n`,
  'tables.yaml': 'tables:\n  greeted:\n    columns: { mail: text }\n    key: [mail]\n',
}
let scratch: string
let a: Platform
let b: Platform
let pkg: WorkflowPackage
const text = (p: object) => JSON.stringify(p)
/** A package changed on purpose, with a hash that fits again: what only the other checks can catch. */
const changed = (f: (p: any) => void) => {
  const p = JSON.parse(text(pkg))
  f(p)
  return { ...p, hash: packageHash(p) }
}
const COUNTED = ['prompts', 'prompt_versions', 'prompt_labels', 'bundles', 'bundle_labels', 'label_history', 'audit_log']
const counts = async (p: Platform) => Object.fromEntries(await Promise.all(COUNTED.map(async (t) => [t, (await p.root.query(`select count(*)::int as n from ${t}`))[0].n])))
const applyTables = async (p: Platform) => {
  const { parseClientTables } = await import('@ap/core')
  const declared = parseClientTables(FILES['tables.yaml'])
  const plan = await p.services.clientTables.plan(T, 'clients/flow', declared)
  await p.services.clientTables.apply(T, 'clients/flow', declared, { hash: plan.hash, by: 'owner' })
}
let n = 0
const run = async (p: Platform, label: string) => {
  const id = `m${++n}`
  const { runId } = await p.services.ingress.api(T, 'flow', { messageId: id, from: 'Sam', subject: 's', body: 'b', attachments: [] }, { label, requestId: id })
  await p.worker.drain()
  const d = (await p.services.runs.get(T, runId))!
  return d.run.status === 'finished' ? d.nodes.find((x) => x.nodeId === 'greet')!.output : `${d.run.status}: ${d.run.error}`
}

beforeAll(async () => {
  scratch = tempDir('import-')
  for (const [f, t] of Object.entries(FILES)) {
    const at = join(scratch, 'clients', 'flow', f)
    mkdirSync(dirname(at), { recursive: true })
    writeFileSync(at, t)
  }
  a = await createPlatform({ env: {} })
  b = await createPlatform({ env: {} })
  for (const p of [a, b]) await p.services.admin.ensureTenant(T)
  await a.services.prompts.addVersion(T, 'flow.greet', 'Hello {{from}}')
  const code = await packCode({ workspaceDir: join(scratch, 'clients'), client: 'flow', ir: { nodes: { greet: { use: BOX } } } as any })
  const base = await a.deployWorkflow(T, YAML, { label: 'draft', code })
  const tuned = await a.services.deployments.retune(T, base.id, { nodeConfig: { greet: { end: '!' } } })
  pkg = parseWorkflowPackage(text((await exportWorkflow(a, { tenant: T, workflow: 'flow', deployment: tuned.id })).pkg))
  await a.services.deployments.setLabel(T, 'flow', 'draft', tuned.id)
}, 120_000)
afterAll(async () => {
  await a?.close()
  await b?.close()
  await removeDir(scratch)
})

describe('importing a workflow', () => {
  it('a dry run says what is new and what is missing, and saves nothing', async () => {
    const before = await counts(b)
    const r = await importWorkflow(b, pkg, { tenant: T, dryRun: true })
    expect(r).toEqual({ workflow: 'flow', prompts: { added: ['flow.greet'], reused: [] }, missing: ['connection "crm" (staging and live)', 'data table "greeted"'] })
    expect(await counts(b)).toEqual(before)
  })

  it('a failure halfway leaves nothing behind', async () => {
    const before = await counts(b)
    const query = `create function stop_it() returns trigger language plpgsql as $$ begin raise exception 'disk full'; end $$; create trigger stop_it before insert on bundle_labels for each row execute function stop_it()`
    await b.root.exec(query)
    try {
      // by now the prompt and the deployment are written
      await expect(importWorkflow(b, pkg, { tenant: T })).rejects.toThrow(/disk full/)
    } finally {
      await b.root.exec('drop trigger stop_it on bundle_labels; drop function stop_it()')
    }
    expect(await counts(b)).toEqual(before)
  })

  it('arrives as a draft, is written in the audit log, and answers as it did where it was made', async () => {
    const r = await importWorkflow(b, pkg, { tenant: T, by: 'tester' })
    const labels = await b.services.deployments.labels(T, 'flow')
    expect(Object.keys(labels)).toEqual(['draft'])
    expect(labels.draft.bundleId).toBe(r.deployment)
    expect((await b.root.query(`select count(*)::int as n from prompt_labels where label = 'live'`))[0].n).toBe(0)
    const log = (await b.services.admin.audit(T)).find((x) => x.action === 'workflow.imported')!
    expect(log).toMatchObject({ actor: 'tester', target: r.deployment, detail: { workflow: 'flow', hash: pkg.hash, newPrompts: ['flow.greet'] } })

    // tables are left to the owner
    expect(await b.services.clientTables.applied(T)).toEqual([])
    for (const p of [a, b]) await applyTables(p)
    const there = await run(a, 'draft')
    expect(there).toEqual({ said: 'Hello Sam!', first: true })
    expect(await run(b, 'draft')).toEqual(there)
    // and what arrived is the same package again
    expect((await exportWorkflow(b, { tenant: T, workflow: 'flow', label: 'draft' })).pkg).toEqual(pkg)
  })

  it('again: the prompt is reused, and live stays where it was', async () => {
    const live = (await b.services.deployments.labels(T, 'flow')).draft.bundleId
    await b.services.deployments.setLabel(T, 'flow', 'live', live)
    const before = await counts(b)
    const r = await importWorkflow(b, pkg, { tenant: T })
    expect(r.prompts).toEqual({ added: [], reused: ['flow.greet'] })
    expect(await counts(b)).toMatchObject({ prompts: before.prompts, prompt_versions: before.prompt_versions, prompt_labels: before.prompt_labels })

    // a new text for a prompt that is live here is a draft of it, no more
    await b.services.prompts.setLabel(T, 'flow.greet', 'live', 1)
    const next = parseWorkflowPackage(text(changed((p) => { p.prompts['flow.greet'] = 'Dear {{from}}' })))
    await importWorkflow(b, next, { tenant: T })
    expect(await run(b, 'draft')).toMatchObject({ said: 'Dear Sam!' })
    expect(await run(b, 'live')).toMatchObject({ said: 'Hello Sam!' })
    expect((await b.services.deployments.labels(T, 'flow')).live.bundleId).toBe(live)
    expect(await b.services.prompts.snapshot(T)).toEqual((await b.services.deployments.get(T, live))!.tuning.prompts)
  })

  it('refuses a damaged, foreign or newer file, and paths that leave the package', () => {
    const refuse = (t: string) => {
      try {
        parseWorkflowPackage(t)
      } catch (e) {
        return (e as Error).message
      }
      return 'accepted'
    }
    expect(refuse(text(pkg).slice(0, -20))).toMatch(/damaged/)
    expect(refuse(text(pkg).replace('Hello', 'Hullo'))).toMatch(/does not match its hash/)
    expect(refuse('null')).toMatch(/not a workflow package/)
    expect(refuse(text(changed((p) => { p.formatVersion = 3 })))).toMatch(/format version is 3/)
    expect(refuse(text(changed((p) => { p.workflow = 'other' })))).toMatch(/named "other"/)
    expect(refuse(text(changed((p) => { p.nodeConfig.ghost = {} })))).toMatch(/box "ghost"/)
    expect(refuse(text(changed((p) => { p.code.components['code/ghost'] = 'flow/schemas/Out.ts' })))).toMatch(/code\/ghost is not where/)
    for (const path of ['../../.env', '../x.ts', 'flow/../../x.ts', '/etc/x.ts', 'C:/x/y.ts', 'flow\\..\\x.ts', 'flow//x.ts', './x.ts', 'flow/.env', 'flow/run.sh', 'x.ts', 'flow/.. /x.ts']) {
      expect(refuse(text(changed((p) => { Object.defineProperty(p.code.files, path, { value: 'x', enumerable: true }) }))), path).toMatch(/is not allowed/)
    }
    // a name with a meaning of its own in JavaScript is dropped, not stored
    const odd = text(pkg).replace('"files":{', '"files":{"__proto__":"x",')
    expect(Object.keys(parseWorkflowPackage(text({ ...JSON.parse(odd), hash: packageHash(JSON.parse(odd)) })).code!.files)).toEqual(Object.keys(pkg.code!.files))
    expect(refuse(text(pkg))).toBe('accepted')
  })

  it('refuses code that reaches outside, boxes nobody has, and a workspace that is not there', async () => {
    const before = await counts(b)
    const file = pkg.code!.components[BOX]
    const reach = parseWorkflowPackage(text(changed((p) => { p.code.files[file] = `import { readFileSync } from 'node:fs'\n${p.code.files[file]}\nreadFileSync('.env')` })))
    await expect(importWorkflow(b, reach, { tenant: T })).rejects.toThrow(/"node:fs" is not part of this deployment/)
    const ghost = parseWorkflowPackage(text(changed((p) => { p.ir.nodes.greet.use = 'code/ghost' })))
    await expect(importWorkflow(b, ghost, { tenant: T })).rejects.toThrow(/does not have the boxes code\/ghost/)
    await expect(importWorkflow(b, pkg, { tenant: 'nope' })).rejects.toThrow(/no workspace "nope"/)
    expect(await counts(b)).toEqual(before)
  })
})

describe('the command', () => {
  // Checks embedded-only .pid lock files that are not created when AP_TEST_ON_POSTGRES uses real Postgres
  it.skipIf(!!process.env.AP_TEST_ON_POSTGRES)('writes to an embedded database only when nothing else has it open', async () => {
    const dir = join(scratch, 'server')
    const file = join(scratch, 'flow.json')
    writeFileSync(file, text(pkg))
    const env = {}
    await expect(importFromFile({ tenant: T, file, env })).rejects.toThrow(/Set DATABASE_URL, or AP_DATA_DIR/)
    await expect(importFromFile({ tenant: T, file, env, dataDir: dir })).rejects.toThrow(/no database/)
    mkdirSync(dir)
    const db = join(dir, 'db')
    const setup = await createPlatform({ env, dataDir: db })
    await setup.services.admin.ensureTenant(T)
    expect(existsSync(`${db}.pid`)).toBe(true)
    await setup.close()
    expect(existsSync(`${db}.pid`)).toBe(false)

    const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'])
    writeFileSync(`${db}.pid`, String(other.pid))
    await expect(importFromFile({ tenant: T, file, env, dataDir: dir })).rejects.toThrow(/Stop the console first/)
    const gone = new Promise((r) => other.once('exit', r))
    other.kill()
    await gone
    // a note left by a program that crashed does not block
    expect(embeddedDatabaseUser(db)).toBeUndefined()
    expect((await importFromFile({ tenant: T, file, env, dataDir: dir })).deployment).toMatch(/^bnd_/)
  }, 120_000)
})

describe('a blueprint workflow on a clean second installation', () => {
  it('passes the same test cases', async () => {
    const made = await platformFor(invoiceMatching, { env: {} })
    const server = await createPlatform({ env: {}, components: blueprintComponents(), fakeModel: combinedFakeModel(blueprints.map((x) => x.fakeModel)), worker: { retryInMs: 0 } })
    try {
      await seedBlueprint(made, invoiceMatching, T)
      const moved = parseWorkflowPackage(text((await exportWorkflow(made, { tenant: T, workflow: 'invoice-matching' })).pkg))
      await server.services.admin.ensureTenant(T)
      const first = await importWorkflow(server, moved, { tenant: T, dryRun: true })
      expect(first.missing).toEqual(['connection "accounting" (staging and live)', 'connection "purchasing" (staging and live)', ...moved.needs.models.map((m) => `model "${m}"`)])
      // what a person sets up there: the systems, the models, and going live
      await invoiceMatching.setup!(server, T)
      for (const m of invoiceMatching.models) await server.services.admin.upsertModel(T, m)
      const { deployment } = await importWorkflow(server, moved, { tenant: T })
      await server.services.deployments.setLabel(T, 'invoice-matching', 'live', deployment!)
      const all = async (p: Platform) => {
        const out = []
        for (const c of invoiceMatching.cases) out.push(await runBlueprintCase(p, invoiceMatching, T, c).then(({ runId: _, ...r }) => r))
        return out
      }
      const results = await all(server)
      expect(results.filter((r) => !r.ok)).toEqual([])
      expect(results).toEqual(await all(made))
    } finally {
      await made.close()
      await server.close()
    }
  }, 120_000)
})
