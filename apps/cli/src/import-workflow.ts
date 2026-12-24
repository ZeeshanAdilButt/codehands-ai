import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { allMigrations, embeddedDatabaseUser } from '@ap/adapters'
import { createPlatform, EnvVault, FileVault, importWorkflow, LayeredVault, type ImportResult } from '@ap/control-api'
import { parseWorkflowPackage } from '@ap/core'
import { blueprintComponents } from '../../../blueprints/index.ts'

const MAX_BYTES = 20 * 1024 * 1024

/** Reads a file made by export-workflow and saves it as a draft. The file is checked before the database is opened. */
export async function importFromFile(o: { tenant: string; file: string; dryRun?: boolean; dataDir?: string; env?: NodeJS.ProcessEnv }): Promise<ImportResult> {
  const env = o.env ?? process.env
  if (!existsSync(o.file)) throw new Error(`There is no file ${o.file}.`)
  if (statSync(o.file).size > MAX_BYTES) throw new Error('This file is larger than 20 MB, so it is not a workflow package.')
  const pkg = parseWorkflowPackage(readFileSync(o.file, 'utf8'))

  const db = o.dataDir && join(o.dataDir, 'db')
  if (!env.DATABASE_URL) {
    // unlike the export there is no default: this one writes
    if (!db) throw new Error('Set DATABASE_URL, or AP_DATA_DIR for the embedded database.')
    if (!existsSync(db)) throw new Error(`There is no database in ${o.dataDir}. Run: pnpm ops migrate`)
    const pid = embeddedDatabaseUser(db)
    if (pid) throw new Error(`Another program (process ${pid}) has this database open, and two at once would damage it. Stop the console first, then import. If no console is running, delete ${db}.pid.`)
  }
  // secrets saved in the console count as set; only read here
  const home = o.dataDir && dirname(resolve(o.dataDir))
  const saved = !env.DATABASE_URL && home ? [new FileVault({ file: join(home, 'vault.enc.json'), keyFile: join(home, 'vault.key'), passphrase: env.JIFFY_VAULT_KEY })] : []
  const p = await createPlatform({ env, vault: new LayeredVault([new EnvVault(env), ...saved]), components: blueprintComponents(), autoMigrate: false, dataDir: env.DATABASE_URL ? undefined : db })
  try {
    const have = new Set((await p.root.query<{ id: number }>('select id from schema_migrations').catch(() => [])).map((r) => r.id))
    if (allMigrations().some((m) => !have.has(m.id))) throw new Error('The database is missing migrations. Run: pnpm ops migrate')
    return await importWorkflow(p, pkg, o)
  } finally {
    await p.close()
  }
}
