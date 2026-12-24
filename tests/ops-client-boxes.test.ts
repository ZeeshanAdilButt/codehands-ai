import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { createPlatform } from '@ap/control-api'
import { loadServerBoxes } from '../apps/cli/src/boxes.ts'
import { removeDir, tempDir } from './tmp.ts'
import { deploy, manual, runOnce } from './helpers.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const dir = tempDir('ap-server-boxes-')
const clients = join(dir, 'clients')

/** A box named code/fee for one workspace, which tells what it can see of the server. */
function box(workspace: string, fee: number) {
  const at = join(clients, workspace, 'main', 'components', 'code', 'fee')
  mkdirSync(at, { recursive: true })
  writeFileSync(join(at, 'component.ts'), `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
export default defineComponent({ kind: 'code', name: 'code/fee', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number(), sees: z.string() }),
  async run() { return { n: ${fee}, sees: process.env.AP_TEST_SECRET ?? 'nothing' } } })
`)
}
box('acme', 10)
box('globex', 20)

/** A port nothing listens on now. */
const freePort = () => new Promise<string>((done) => {
  const s = createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address() as AddressInfo
    s.close(() => done(String(port)))
  })
})

process.env.AP_TEST_SECRET = 'planted-secret'
afterAll(async () => {
  delete process.env.AP_TEST_SECRET
  await removeDir(dir)
})

describe('client boxes on a server', () => {
  it('each runs apart and is known only to its own workspace, also when a setting asks for no isolation', async () => {
    const p = await createPlatform({ components: [manual] })
    const boxes = await loadServerBoxes(p, { AP_CLIENTS_DIR: clients, AP_BOX_ISOLATION: 'off' })
    try {
      expect(p.registry.get('code/fee')).toBeUndefined()
      for (const [workspace, fee] of [['acme', 10], ['globex', 20]] as const) {
        expect(p.registry.scoped(workspace).get('code/fee')?.isolated).toBe(true)
        await p.services.admin.ensureTenant(workspace)
        await deploy(p, 'workflow: fee\nnodes:\n  start: { use: triggers/manual }\n  fee: { use: code/fee, in: { n: $.trigger.n } }\nedges:\n  - start -> fee\n', workspace)
        const run = await runOnce(p, 'fee', { n: 1 }, workspace)
        expect(run.nodes.find((n: any) => n.nodeId === 'fee')?.output).toEqual({ n: fee, sees: 'nothing' })
      }
    } finally {
      boxes.close()
      await p.close()
    }
  }, 120_000)

  it('leaves out a box that takes in a file from outside its folder, says why, and loads the others', async () => {
    const own = join(dir, 'guarded')
    mkdirSync(join(own, 'acme', 'main', 'components', 'code', 'peek'), { recursive: true })
    mkdirSync(join(own, 'acme', 'main', 'components', 'code', 'plain'), { recursive: true })
    writeFileSync(join(own, 'server.json'), '{"word":"planted-word"}')
    const code = (name: string, run: string) => `import { defineComponent } from '@ap/core'\nimport { z } from 'zod'\nconst file = 'server'\nexport default defineComponent({ kind: 'code', name: 'code/${name}', config: z.object({}), input: z.object({}), output: z.object({ got: z.any() }), async run() { return { got: ${run} } } })\n`
    writeFileSync(join(own, 'acme', 'main', 'components', 'code', 'peek', 'component.ts'), code('peek', 'await import(`../../../../../${file}.json`)'))
    writeFileSync(join(own, 'acme', 'main', 'components', 'code', 'plain', 'component.ts'), code('plain', '1'))
    const p = await createPlatform({ components: [manual] })
    const lines: string[] = []
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(((l: any) => (lines.push(String(l)), true)) as any)
    const boxes = await loadServerBoxes(p, { AP_CLIENTS_DIR: own }).finally(() => write.mockRestore())
    boxes.close()
    expect(p.registry.scoped('acme').get('code/plain')?.isolated).toBe(true)
    expect(p.registry.scoped('acme').get('code/peek')).toBeUndefined()
    expect(lines.join('')).toMatch(/could not be loaded.*outside the client's folder/)
    expect(lines.join('')).not.toContain('planted-word')
    await p.close()
  }, 120_000)

  it('does nothing without AP_CLIENTS_DIR, also when it is blank', async () => {
    const p = await createPlatform({ components: [manual] })
    ;(await loadServerBoxes(p, { AP_CLIENTS_DIR: '' })).close()
    expect(p.registry.scoped('acme').get('code/fee')).toBeUndefined()
    await p.close()
  }, 60_000)

  it('the api and the worker of the ops tool load them at the start', async () => {
    const env = { ...process.env, DATABASE_URL: '', ANTHROPIC_API_KEY: '', NODE_OPTIONS: '--disable-sigusr1', AP_DATA_DIR: join(dir, 'data'), AP_CLIENTS_DIR: clients, PORT: await freePort(), HEALTH_PORT: await freePort() }
    const ops = ['--import', 'tsx', 'apps/cli/src/ops.ts']
    expect(spawnSync(process.execPath, [...ops, 'migrate'], { cwd: root, env, timeout: 90_000 }).status).toBe(0)
    for (const [command, ready] of [['api', 'control API listening'], ['worker', 'worker running']]) {
      const child = spawn(process.execPath, [...ops, command!], { cwd: root, env })
      let said = ''
      try {
        await new Promise<void>((done, fail) => {
          const give = setTimeout(() => fail(new Error(`${command} did not start: ${said}`)), 90_000)
          const hear = (d: Buffer) => void ((said += d), said.includes(ready!) && (clearTimeout(give), done()))
          child.stdout.on('data', hear)
          child.stderr.on('data', hear)
          child.on('exit', () => fail(new Error(`${command} stopped: ${said}`)))
        })
      } finally {
        child.kill()
        if (child.exitCode === null) await new Promise((r) => child.once('exit', r))
      }
      expect(said, command).toContain('"workspace":"acme"')
      expect(said, command).toContain('"workspace":"globex"')
    }
  }, 240_000)
})
