import { afterAll, describe, expect, it } from 'vitest'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPlatform, FileVault } from '@ap/control-api'
import { openOnChosenDatabase, upgradeCopyDir } from '@ap/console'
import { backupData } from '../src/shell-lib.ts'

// a folder name outside ASCII: Node 22 on Windows can copy such a path to a garbled one
const root = mkdtempSync(join(tmpdir(), 'jiffy-José 中-'))
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }))

const data = join(root, 'data')
const open = () => (mkdirSync(join(data, 'platform'), { recursive: true }), openOnChosenDatabase({ dataDir: data, env: {}, keepCopy: true }, (db) => createPlatform({ ...db, dataDir: join(data, 'platform', 'db'), env: {} })))
const names = async (p: Awaited<ReturnType<typeof createPlatform>>) => (await p.root.query<{ name: string }>('select name from tenants order by id')).map((r) => r.name)
const vault = () => new FileVault({ file: join(data, 'vault.enc.json'), keyFile: join(data, 'vault.key') })

describe('the data folder of the desktop app', () => {
  // Verifies embedded DB folder files (db.execution-key and codehands-schema) that do not exist on real Postgres
  it.skipIf(!!process.env.AP_TEST_ON_POSTGRES)('a backup taken while stopped can be put back, and a copy is kept before an upgrade', async () => {
    const first = await open()
    await first.platform.root.query("insert into tenants (id, name) values ('t1', 'Kept')")
    await vault().set('TOKEN', 'value-1')
    // without this key the hidden values of recorded runs could not be read after a restore
    const sealing = readFileSync(join(data, 'platform', 'db.execution-key'), 'utf8')
    writeFileSync(join(data, 'server.pid'), '1')
    await first.platform.close()
    await first.close()
    expect(existsSync(upgradeCopyDir(data)), 'a new database has nothing to copy').toBe(false)

    expect(() => backupData(data, join(data, 'inside'))).toThrow(/outside the data folder/)
    const parent = join(root, 'backups')
    mkdirSync(parent)
    const copy = backupData(data, parent, new Date('2026-01-02T03:04:05Z'))
    expect(readdirSync(parent)).toEqual(['Code Hands AI backup 2026-01-02 03-04-05'])
    expect(existsSync(join(copy, 'server.pid'))).toBe(false)

    // damage it, then put the backup back the way the document says
    rmSync(data, { recursive: true, force: true })
    cpSync(copy, data, { recursive: true, filter: () => true })

    // as if an older version wrote this database
    writeFileSync(join(data, 'platform', 'db', 'codehands-schema'), 'older\n')
    const again = await open()
    try {
      expect(await names(again.platform)).toContain('Kept')
      expect(await vault().get('TOKEN')).toBe('value-1')
      expect(readFileSync(join(data, 'platform', 'db.execution-key'), 'utf8')).toBe(sealing)
      expect(readFileSync(join(upgradeCopyDir(data), 'codehands-schema'), 'utf8')).toBe('older\n')
      expect(readFileSync(join(data, 'platform', 'db', 'codehands-schema'), 'utf8')).not.toContain('older')
    } finally {
      await again.platform.close()
      await again.close()
    }
  }, 180_000)
})
