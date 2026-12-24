import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { setComponentImporter } from '@ap/builder'
import { createConsoleContext } from '../src/index.ts'

const repoRoot = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..')
mkdirSync(join(repoRoot, '.data'), { recursive: true })
const scratch = mkdtempSync(join(repoRoot, '.data', 'iso-desk-'))
afterAll(() => {
  setComponentImporter(undefined)
  rmSync(scratch, { recursive: true, force: true })
})

/** The console as the desktop app starts it (projects mode), and what its log says about isolation. */
async function saidAtStart(name: string, env: NodeJS.ProcessEnv): Promise<string> {
  const lines: string[] = []
  const write = vi.spyOn(process.stderr, 'write').mockImplementation(((l: any) => (lines.push(String(l)), true)) as any)
  try {
    const c = await createConsoleContext({ repoRoot, dataDir: join(scratch, name), memory: true, projects: { registryFile: join(scratch, name, 'projects.json') }, env: { PATH: process.env.PATH, ...env } })
    await c.close()
  } finally {
    write.mockRestore()
  }
  return lines.join('')
}

describe('client boxes of the desktop app', () => {
  it('run apart from the server unless that is switched off', async () => {
    expect(await saidAtStart('default', {})).not.toContain('box isolation is off')
    expect(await saidAtStart('off', { AP_BOX_ISOLATION: 'off' })).toContain('box isolation is off')
  }, 120_000)
})
