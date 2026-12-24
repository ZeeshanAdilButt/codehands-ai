import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { setComponentImporter } from '@ap/builder'
import { createConsoleContext, type ConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
mkdirSync(join(repoRoot, '.data'), { recursive: true })
const scratch = mkdtempSync(join(repoRoot, '.data', 'iso-'))

function clientBox(clients: string) {
  const dir = join(clients, 'demo-shop', 'acme', 'components', 'code', 'fee')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'component.ts'), `
import { defineComponent } from '@ap/core'
import { z } from 'zod'
const atTop = process.env.AP_TEST_SECRET ?? 'none'
export default defineComponent({ kind: 'code', name: 'code/fee', description: atTop, config: z.object({}), input: z.object({}), output: z.object({ n: z.number() }), async run() { return { n: 1 } } })
`)
}

async function started(name: string, env: NodeJS.ProcessEnv): Promise<ConsoleContext> {
  const clientsDir = join(scratch, name, 'clients')
  clientBox(clientsDir)
  return createConsoleContext({ repoRoot, dataDir: join(scratch, name, 'data'), clientsDir, memory: true, env: { PATH: process.env.PATH, ...env } })
}

process.env.AP_TEST_SECRET = 'planted-secret'
afterAll(() => {
  setComponentImporter(undefined)
  delete process.env.AP_TEST_SECRET
  rmSync(scratch, { recursive: true, force: true })
})

describe('client boxes of the local console', () => {
  it('run apart from the server unless that is switched off', async () => {
    const c = await started('default', {})
    const def = c.p.registry.scoped('demo-shop').get('code/fee')!
    expect([def.isolated, def.description]).toEqual([true, 'none'])
    await c.close()
  }, 60_000)
})
