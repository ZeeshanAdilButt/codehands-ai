import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPgliteDatabase } from '@ap/adapters'
import { createPlatform } from '@ap/control-api'
import { sealState } from '@ap/ports'
import type { DatabaseRoot } from '@ap/ports'
import { removeDir, tempDir } from './tmp.ts'

const A = 'a'.repeat(64)
const B = 'b'.repeat(64)
const env = (key?: string, more: Record<string, string> = {}) => ({ ...(key ? { AP_EXECUTION_KEY: key } : {}), ...more })
const sealed = (key: string) => sealState(['t', 'run-1', 'input'], '[]', Buffer.from(key, 'hex'))

describe('the key for hidden run values', () => {
  const dir = tempDir('ap-exec-key-')
  let database: DatabaseRoot
  const before = process.env.AP_EXECUTION_KEY
  beforeAll(() => void delete process.env.AP_EXECUTION_KEY)
  afterAll(async () => {
    if (before !== undefined) process.env.AP_EXECUTION_KEY = before
    await removeDir(dir)
  })

  /** A database as an earlier version leaves it: a sealed value, and no record of which key made it. */
  async function withSealedRun(key: string) {
    database = await createPgliteDatabase()
    const p = await createPlatform({ database, env: env() })
    await p.close()
    await database.query(`insert into runs (id, tenant_id, workflow, bundle_id, status, mode, trigger_kind, input, private_input) values ('run-1', 't', 'w', 'b', 'finished', 'live', 'api', '{}'::jsonb, $1)`, [sealed(key)])
  }
  const open = (o: { key?: string; file?: string; more?: Record<string, string> }) =>
    createPlatform({ database, env: env(o.key, o.more), executionKeyFile: o.file })

  it('makes a new key file when the database holds nothing sealed', async () => {
    database = await createPgliteDatabase()
    const file = join(dir, 'empty.key')
    await (await open({ file })).close()
    expect(readFileSync(file, 'utf8')).toMatch(/^[a-f0-9]{64}$/)
    await database.close()
  }, 60_000)

  it('does not make a new key file over sealed values, unless told to go on without them', async () => {
    await withSealedRun(A)
    const file = join(dir, 'gone.key')
    await expect(open({ file })).rejects.toThrow(/gone\.key.*backup.*AP_ACCEPT_NEW_EXECUTION_KEY/s)
    expect(existsSync(file)).toBe(false)
    await (await open({ file, more: { AP_ACCEPT_NEW_EXECUTION_KEY: '1' } })).close()
    expect(existsSync(file)).toBe(true)
    // accepted once: the next start needs no setting
    await (await open({ file })).close()
    await database.close()
  }, 60_000)

  it('notices a wrong key at the start, also on a database that never recorded one', async () => {
    await withSealedRun(A)
    await expect(open({ key: B })).rejects.toThrow('AP_EXECUTION_KEY')
    await (await open({ key: A })).close()
    // the right key is now recorded, so it is checked even after the sealed values are purged
    await database.query('update runs set private_input = null')
    await expect(open({ key: B })).rejects.toThrow('AP_EXECUTION_KEY')
    const file = join(dir, 'other.key')
    writeFileSync(file, B)
    await expect(open({ file })).rejects.toThrow(/other\.key/)
    rmSync(file)
    await expect(open({ file })).rejects.toThrow(/other\.key/)
    await (await open({ key: B, more: { AP_ACCEPT_NEW_EXECUTION_KEY: '1' } })).close()
    await (await open({ key: B })).close()
    await database.close()
  }, 60_000)

  it('lets a process that does not migrate check after the migrations are there', async () => {
    await withSealedRun(A)
    const p = await createPlatform({ database, env: env(B), autoMigrate: false })
    await expect(p.checkExecutionKey()).rejects.toThrow('AP_EXECUTION_KEY')
    await p.close()
    await database.close()
  }, 60_000)
})
