import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { removeDir, tempDir } from './tmp.ts'

const root = fileURLToPath(new URL('..', import.meta.url))

/** `pnpm ops <command>` with an embedded database and only the settings given. */
async function ops(command: string, settings: Record<string, string>) {
  const dir = tempDir('ap-settings-')
  const env = { ...process.env, DATABASE_URL: '', ANTHROPIC_API_KEY: '', AP_DATA_DIR: dir, ...settings }
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/ops.ts', command], { cwd: root, env, encoding: 'utf8', timeout: 120_000 })
  const madeDatabase = existsSync(join(dir, 'db'))
  await removeDir(dir)
  return { status: r.status, said: r.stderr, madeDatabase }
}

describe('settings that are checked before anything is opened', () => {
  it('migrate creates nothing while a setting still has the template value', async () => {
    const r = await ops('migrate', { POSTGRES_PASSWORD: 'CHANGE' })
    expect(r.status).toBe(1)
    expect(r.said).toContain('POSTGRES_PASSWORD')
    expect(r.madeDatabase).toBe(false)
  })

  it.each([
    ['AP_CONSOLE_URL', 'app.example.com'],
    ['AP_PUBLIC_URL', 'localhost:8787'],
  ])('the api names %s when it is not a web address, in one line', async (name, value) => {
    const r = await ops('api', { [name]: value })
    expect(r.status).toBe(1)
    expect(r.said.trim().split('\n')).toEqual([expect.stringContaining(`${name} must be a full address such as https://app.example.com`)])
  })

  it('the database password in the template is empty, so compose stops before Postgres is set up with it', () => {
    expect(readFileSync(join(root, 'deploy/env/agency-cloud.env.example'), 'utf8')).toMatch(/^POSTGRES_PASSWORD=\r?$/m)
  })
})

describe('the embedded database takes one program at a time', () => {
  it('ops leaves it alone while another program has it open', async () => {
    const dir = tempDir('ap-in-use-')
    // what a running console writes beside its database
    writeFileSync(join(dir, 'db.pid'), String(process.pid))
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/ops.ts', 'outbox'], { cwd: root, env: { ...process.env, DATABASE_URL: '', AP_DATA_DIR: dir }, encoding: 'utf8', timeout: 120_000 })
    const opened = existsSync(join(dir, 'db'))
    await removeDir(dir)
    expect(r.status).toBe(1)
    expect(r.stderr).toContain('Stop the console first')
    expect(opened).toBe(false)
  })
})
