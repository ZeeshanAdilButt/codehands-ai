import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { bundleBox } from '../src/component-loader.ts'
import { boxEnv, closeBoxes, inBox } from '../src/isolation/runner.ts'
import { boxSource, clientFolder, never, repoRoot, run } from './box-fixture.ts'

const f = clientFolder()
afterAll(closeBoxes)
const limits = { memoryMb: 64, processes: 2 }
const generatedBox = `
import { defineComponent, exit, RetryWithFeedback } from '@ap/core'
import { library } from '@ap/components'
import { Line } from '../../../schemas/index.ts'
import * as contract from './contract.ts'
export default defineComponent({
  kind: 'code', name: 'code/fee', config: contract.config, input: contract.input, output: contract.output, ports: ['big', 'small'],
  async run({ input, config }) { const total = input.lines.reduce((s, l) => s + l.qty, 0) * config.rate; return exit(total > 10 ? 'big' : 'small', { total, n: library.length }) },
})
`

describe('a box in its own process', () => {
  it('loads a generated box with everything bundled, and describes it', async () => {
    f.write('schemas/index.ts', "import { z } from 'zod'\nexport const Line = z.object({ sku: z.string(), qty: z.number() })\n")
    f.write('components/code/fee/contract.ts', "import { z } from 'zod'\nimport { Line } from '../../../schemas/index.ts'\nexport const config = z.object({ rate: z.number().default(2) })\nexport const input = z.object({ lines: z.array(Line), note: z.string().optional() })\nexport const output = z.object({ total: z.number(), n: z.number() })\n")
    const file = f.write('components/code/fee/component.ts', generatedBox)
    const def = (await f.importer()(file)).default as any
    expect([def.name, def.kind, def.ports, def.isolated]).toEqual(['code/fee', 'code', ['big', 'small'], true])
    expect(Object.keys(def.config.shape)).toEqual(['rate'])
    expect(def.config.parse({})).toEqual({ rate: 2 })
    const out = await def.run({ input: { lines: [{ sku: 'a', qty: 9 }] }, config: { rate: 2 }, ctx: { signal: never() }, checked: true })
    expect(out).toEqual({ $port: 'big', output: { total: 18, n: expect.any(Number) } })
  })

  it('sees none of the server environment, when it loads or when it runs', async () => {
    process.env.AP_TEST_SECRET = 'planted-secret'
    const def = await f.box('env', boxSource('env', "return { got: [atTop, process.env.AP_TEST_SECRET ?? 'none'] }", "const atTop = process.env.AP_TEST_SECRET ?? 'none'"))
    expect(await run(def)).toEqual({ got: ['none', 'none'] })
    expect(Object.keys(boxEnv({ AP_TEST_SECRET: 'x', NODE_OPTIONS: 'y', SystemRoot: 'C:\\W' }))).toEqual(['SystemRoot'])
  })

  it('reads no file, opens no database file, starts no program or thread', async () => {
    const secret = join(f.base, 'vault.key')
    writeFileSync(secret, 'planted-secret')
    const attempts = [
      `(await import('node:fs')).readFileSync(${JSON.stringify(secret)}, 'utf8')`,
      `new (await import('node:sqlite')).DatabaseSync(${JSON.stringify(secret)})`,
      `(await import('node:child_process')).execSync('node -v')`,
      `new (await import('node:worker_threads')).Worker('1', { eval: true })`,
      `process.kill(process.ppid)`,
      `process._debugProcess(process.ppid)`,
      ...(process.platform === 'linux' ? [`(await import('node:fs')).readFileSync('/proc/' + process.ppid + '/environ', 'utf8')`] : []),
    ]
    const body = `const got = []; ${attempts.map((a) => `try { ${a}; got.push('allowed') } catch (e) { got.push('refused') }`).join(';')}; return { got }`
    const def = await f.box('files', boxSource('files', body))
    expect((await run(def)).got).toEqual(attempts.map(() => 'refused'))
  })

  it('is killed when its try is over, while the server goes on', async () => {
    const def = await f.box('loop', boxSource('loop', 'for (;;) {}'))
    let ticks = 0
    const tick = setInterval(() => ticks++, 100)
    const stop = new AbortController()
    setTimeout(() => stop.abort(new Error('took longer than 1s')), 1000)
    const started = Date.now()
    await expect(run(def, {}, { signal: stop.signal })).rejects.toThrow('took longer than 1s')
    clearInterval(tick)
    expect(Date.now() - started).toBeLessThan(4000)
    expect(ticks).toBeGreaterThan(5)
  })

  it('that loops while it loads does not load', async () => {
    await expect(f.box('loop-top', boxSource('loop-top', 'return { got: 1 }', 'for (;;) {}'), { loadMs: 2000 })).rejects.toThrow('did not finish loading in 2 seconds')
  })

  it('cannot bundle a file from outside its client folder', async () => {
    writeFileSync(join(f.base, 'secret.json'), '{"key":"planted-secret"}')
    const file = f.write('components/code/out/component.ts', boxSource('out', 'return { got: s }', "import s from '../../../../../secret.json'"))
    await expect(bundleBox(file, { repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod') })).rejects.toThrow(/imports "..\/..\/..\/..\/..\/secret.json", which is outside/)
  })

  it('that sends more than a message may hold is stopped, not read', async () => {
    const def = await f.box('flood', boxSource('flood', "return { got: 'x'.repeat(65 * 1024 * 1024) }"), { limits: { memoryMb: 512, processes: 2 } })
    await expect(run(def)).rejects.toThrow('more than 64 MB')
  })

  // bounded on purpose: with no limit these would still end, so a broken watch cannot take the machine down
  it('is stopped when it fills the heap', async () => {
    const def = await f.box('heap', boxSource('heap', 'const a = []; for (let i = 0; i < 100; i++) a.push(new Array(1e6).fill(i)); for (;;) {}'), { limits })
    await expect(run(def)).rejects.toThrow('more memory than it may (64 MB)')
  })

  it('is stopped when it fills buffers, which the heap limit does not count', async () => {
    const def = await f.box('buffers', boxSource('buffers', 'const a = []; for (let i = 0; i < 60; i++) { a.push(Buffer.alloc(16e6, 1)); await new Promise((r) => setTimeout(r, 20)) } for (;;) {}'), { limits })
    const stop = new AbortController()
    const t = setTimeout(() => stop.abort(new Error('the time limit came first')), 30_000)
    await expect(run(def, {}, { signal: stop.signal })).rejects.toThrow('more memory than it may (64 MB)')
    clearTimeout(t)
  })

  it('takes only the messages the server knows', async () => {
    const bundle = await bundleBox(f.write('components/code/raw/component.ts', boxSource('raw', "(await import('node:fs')).writeSync(1, '{\"t\":\"call\",\"id\":\"x\"}\\n'); await new Promise((r) => setTimeout(r, 5000)); return { got: 1 }")), { repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod') })
    await expect(inBox({ op: 'run', bundle, input: {}, config: {}, plain: {}, missing: [] }, { signal: never(), limits, call: async () => null })).rejects.toThrow('does not take')
  })
})
