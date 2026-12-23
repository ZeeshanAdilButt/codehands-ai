import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConsoleContext } from '../src/index.ts'

const scratch = mkdtempSync(join(tmpdir(), 'jiffy-ai-key-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

const filesUnder = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]))

describe('an Anthropic key an older version saved in settings.json', () => {
  it('is moved to the encrypted vault at start, and still used', async () => {
    const dataDir = join(scratch, 'data')
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ anthropicApiKey: 'sk-ant-old-plain-wxyz', claudeModel: 'kept' }))
    const c = await createConsoleContext({ memory: true, dataDir, clientsDir: join(scratch, 'clients'), env: {}, modelFetch: async () => Response.json({ data: [] }) })
    try {
      expect(c.settings.read()).toEqual({ claudeModel: 'kept' })
      for (const f of filesUnder(dataDir)) expect(readFileSync(f, 'utf8'), f).not.toContain('sk-ant-old-plain')
      expect(JSON.parse((await c.aiVault.get('anthropic'))!)).toEqual({ apiKey: 'sk-ant-old-plain-wxyz' })
      expect((await c.providers.get('anthropic').check()).ready).toBe(true)
    } finally {
      await c.close()
    }
  }, 120_000)
})
