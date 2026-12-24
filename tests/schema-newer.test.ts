import { describe, it, expect, afterAll, beforeAll } from 'vitest'
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPgliteDatabase } from '@ap/adapters'
import { createApp, createPlatform, migrateAll, NewerDatabaseError, schemaState, APP_VERSION, type Platform } from '@ap/control-api'
import { DatabaseStartError, openOnChosenDatabase, upgradeCopyDir } from '../apps/console/src/database.ts'
import { tempDir } from './tmp.ts'

let p: Platform
let app: ReturnType<typeof createApp>
const readyz = async () => {
  const r = await app.request('/readyz')
  return { status: r.status, body: await r.json() }
}
const record = (id: number, name: string, table = 'schema_migrations') => p.root.query(`insert into ${table} (id, name) values ($1, $2)`, [id, name])
const forget = (id: number, table = 'schema_migrations') => p.root.query(`delete from ${table} where id = $1`, [id])

beforeAll(async () => {
  p = await createPlatform()
  app = createApp(p)
})
afterAll(() => p.close())

describe('a database from a newer version', () => {
  it('is complete for this version after a normal start', async () => {
    const s = await schemaState(p.root)
    expect([s.missing, s.unknown, s.breaking]).toEqual([[], [], []])
    expect((await readyz()).status).toBe(200)
  })

  it('is refused when it holds a breaking change this version does not know, in either list', async () => {
    for (const table of ['schema_migrations', 'quality_migrations']) {
      await record(9000, 'breaking: x', table)
      await expect(migrateAll(p.root)).rejects.toThrow(NewerDatabaseError)
      await expect(migrateAll(p.root)).rejects.toThrow(`This database was upgraded by a newer Code Hands AI (migration 9000). Version ${APP_VERSION} cannot use it.`)
      expect((await readyz()).status).toBe(503)
      await forget(9000, table)
    }
  })

  it('is used, and said so, when the newer changes only add', async () => {
    await record(9001, 'extra column')
    await expect(migrateAll(p.root)).resolves.toEqual([])
    expect(await readyz()).toMatchObject({ status: 200, body: { ok: true, newerDatabase: [9001] } })
    await forget(9001)
  })

  it('readiness sees a missing connector or quality migration', async () => {
    await forget(300)
    expect(await readyz()).toMatchObject({ status: 503, body: { missingMigrations: [300] } })
    await record(300, 'connector state and review delivery')
    await forget(2, 'quality_migrations')
    expect(await readyz()).toMatchObject({ status: 503, body: { missingQualityMigrations: [2] } })
    await record(2, 'quality row level security', 'quality_migrations')
  })

  it('counts a database with no tables as missing everything', async () => {
    const empty = await createPgliteDatabase()
    const s = await schemaState(empty)
    expect(s.missing).toContain(1)
    expect(s.missingQuality).toContain(1)
    await empty.close()
  })
})

describe('the console on a newer database', () => {
  it('says one plain line, and keeps the copy made before the upgrade', async () => {
    const dataDir = tempDir('newer-')
    const folder = join(dataDir, 'platform', 'db')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'PG_VERSION'), '16')
    // what a newer version leaves behind: the list of changes it knows, longer than this one's
    writeFileSync(join(folder, 'codehands-schema'), '1,2,9000;1,2\n')
    const start = openOnChosenDatabase({ dataDir, env: {}, keepCopy: true }, async () => {
      throw new NewerDatabaseError(9000)
    })
    await expect(start).rejects.toThrow(DatabaseStartError)
    await expect(start).rejects.toThrow(/newer Code Hands AI \(migration 9000\)/)
    expect(existsSync(upgradeCopyDir(dataDir))).toBe(false)
    rmSync(dataDir, { recursive: true, force: true })
  })
})
