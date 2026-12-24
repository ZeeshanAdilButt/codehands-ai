import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allMigrations } from '@ap/adapters'
import { createPlatform, EnvVault, exportWorkflow, FileVault, LayeredVault, type Platform } from '@ap/control-api'
import type { ComponentDef, WorkflowPackage } from '@ap/core'
import { blueprints } from '../../../blueprints/index.ts'

const CONSOLE_DATA = fileURLToPath(new URL('../../../.data/console/platform', import.meta.url))

export interface ExportOptions {
  tenant: string
  workflow: string
  out: string
  deployment?: string
  label?: string
  /** Folder of the embedded database, as in AP_DATA_DIR. Default: the console's own. Not used with DATABASE_URL. */
  dataDir?: string
  env?: NodeJS.ProcessEnv
}

/** Writes one deployment to a file. Changes nothing in the database it reads. */
export async function exportToFile(o: ExportOptions): Promise<{ deployment: string; pkg: WorkflowPackage; out: string }> {
  const env = o.env ?? process.env
  const dir = o.dataDir ?? CONSOLE_DATA
  // the console keeps its secrets and its choice of database one folder up; both are only read here
  const home = dirname(resolve(dir))
  const open = (name: string, key: string) => new FileVault({ file: join(home, name), keyFile: join(home, key), passphrase: env.JIFFY_VAULT_KEY })
  const read = async (v: FileVault, ref: string) => {
    const value = await v.get(ref)
    // without the saved secrets the export could not tell whether one of them is in the package
    if (v.error) throw new Error(`The export stopped, nothing was written. ${v.error}`)
    return value
  }
  const saved = open('vault.enc.json', 'vault.key')
  await read(saved, '')
  const databaseUrl = env.DATABASE_URL || (await read(open('database.enc.json', 'database.key'), 'DATABASE_URL'))

  const temp = mkdtempSync(join(tmpdir(), 'ap-export-'))
  let p: Platform | undefined
  try {
    if (!databaseUrl) {
      if (!existsSync(join(dir, 'db'))) throw new Error(`There is no database in ${dir}. Set DATABASE_URL, or AP_DATA_DIR for the embedded database.`)
      // The embedded database is for one program at a time and has no lock. A copy is safe while the console runs.
      cpSync(join(dir, 'db'), join(temp, 'db'), { recursive: true, filter: (f) => basename(f) !== 'postmaster.pid' })
    }
    const seen = new Set<string>()
    const components: ComponentDef[] = blueprints.flatMap((b) => b.components).filter((d) => !seen.has(d.name) && !!seen.add(d.name))
    try {
      p = await createPlatform({
        env, components, vault: new LayeredVault([new EnvVault(env), saved]), codeCacheDir: join(temp, 'code'),
        ...(databaseUrl ? { databaseUrl, autoMigrate: false } : { dataDir: join(temp, 'db') }),
      })
    } catch (e) {
      if (databaseUrl) throw e
      throw new Error(`The copy of the database could not be opened. If the console is running, stop it and try again. (${(e as Error).message})`)
    }
    if (databaseUrl) {
      const have = new Set((await p.root.query<{ id: number }>('select id from schema_migrations')).map((r) => r.id))
      if (allMigrations().some((m) => !have.has(m.id))) throw new Error('The database is missing migrations. Run: pnpm ops migrate')
    }
    const { deployment, pkg } = await exportWorkflow(p, o)
    const out = resolve(o.out)
    mkdirSync(dirname(out), { recursive: true })
    writeFileSync(out, JSON.stringify(pkg, null, 2) + '\n')
    return { deployment, pkg, out }
  } finally {
    await p?.close()
    // the copy holds client data
    rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
  }
}
