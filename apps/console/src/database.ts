import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { allMigrations } from '@ap/adapters'
import { QUALITY_MIGRATIONS } from '@ap/quality'
import { FileVault, maskConnectionString, ExecutionKeyError, NewerDatabaseError, reachPostgres, type ProbeConnect } from '@ap/control-api'
import type { DatabaseRoot } from '@ap/ports'

/**
 * Which database the console runs on, decided once at start: DATABASE_URL from the environment, else the one saved on
 * the Database screen, else the built-in one. The saved connection string has its own encrypted file in the data folder,
 * apart from the connector vault, so no workflow connection can name it.
 */
export class DatabaseSetting {
  readonly file: string
  private vault: FileVault

  constructor(dataDir: string, passphrase?: string) {
    this.file = join(dataDir, 'database.enc.json')
    this.vault = new FileVault({ file: this.file, keyFile: join(dataDir, 'database.key'), passphrase })
  }

  /** Throws when something is saved and cannot be opened: that must never look like "nothing saved". */
  async saved(): Promise<string | undefined> {
    this.vault.error = undefined
    const value = await this.vault.get('DATABASE_URL')
    if (this.vault.error) throw new DatabaseStartError(`The saved database choice in ${this.file} could not be opened. ${this.vault.error} Delete that file to go back to the built-in database.`)
    return value || undefined
  }

  save(connectionString: string): Promise<void> {
    return this.vault.set('DATABASE_URL', connectionString)
  }

  clear(): void {
    rmSync(this.file, { force: true })
  }
}

/** The console cannot start on the database it was told to use. The message is plain and holds no password. */
export class DatabaseStartError extends Error {
  /** True when it is the built-in database itself, so switching to it is no way out. */
  builtin = false
}

/** How Postgres is reached and opened; tests pass stand-ins. */
export interface PostgresAccess {
  connect?: ProbeConnect
  open?: (connectionString: string) => DatabaseRoot | Promise<DatabaseRoot>
}

/** What the running console is using, kept from the start so the screen can tell it apart from what was saved since. */
export interface DatabaseUse {
  setting: DatabaseSetting
  source: 'environment' | 'saved' | 'builtin'
  /** A secret. Only ever shown through `maskConnectionString`. */
  url?: string
  /** Where the built-in database lives. */
  folder: string
  connect?: ProbeConnect
}

const startError = (setting: DatabaseSetting, url: string, why: unknown) =>
  new DatabaseStartError(
    `The saved database ${maskConnectionString(url)} could not be used: ${reason(why)} Nothing was switched. To start on the built-in database again, delete ${setting.file}. To use another Postgres, set DATABASE_URL.`,
  )

const envError = (url: string, why: unknown) =>
  new DatabaseStartError(
    `The database in DATABASE_URL (${maskConnectionString(url)}) could not be used: ${reason(why)} Nothing was switched. Check that the server is running and the address is right, or remove DATABASE_URL to use the built-in database.`,
  )

/** One line. A refused connection can come as a group of errors with no message of its own, only a code. */
const reason = (why: unknown) => {
  const e = why as { message?: string; code?: string }
  return (e.message || e.code || 'no reason was given').split('\n')[0]!.replace(/\.?$/, '.')
}

/** Every change this version makes to a database. A built-in one that has seen another list is about to be upgraded. */
const schemaOfThisVersion = () => [allMigrations().map((m) => m.id), QUALITY_MIGRATIONS.map((m) => m.id)].map((ids) => ids.join(',')).join(';')
const SCHEMA_FILE = 'codehands-schema'
/** Where the last copy from before an upgrade is kept. */
export const upgradeCopyDir = (dataDir: string) => join(dataDir, 'platform', 'db-before-upgrade')
const read = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8').trim() : '')

/** Whether the recorded lists hold a change this version does not have. */
const madeByNewer = (last: string, want: string) => last.split(';').some((list, i) => {
  const known = (want.split(';')[i] ?? '').split(',')
  // only a migration id counts: anything else in the file says nothing about which version wrote it
  return list.split(',').some((id) => /^\d+$/.test(id) && !known.includes(id))
})

/** Copies the built-in database aside before this version changes it. A second try keeps the first copy: the database may be half upgraded by then. */
function copyBeforeUpgrade(dataDir: string, folder: string) {
  const want = schemaOfThisVersion()
  const last = read(join(folder, SCHEMA_FILE))
  if (!existsSync(join(folder, 'PG_VERSION')) || last === want) return
  // going back to an older version is not an upgrade: copying now would replace the copy made before the newer one
  if (madeByNewer(last, want)) return
  const copy = upgradeCopyDir(dataDir)
  if (existsSync(copy) && read(copy + '.for') === want) return
  try {
    rmSync(copy + '.tmp', { recursive: true, force: true })
    mkdirSync(dirname(copy), { recursive: true })
    // the filter keeps Node 22 on Windows from writing a non-English path under a garbled name
    cpSync(folder, copy + '.tmp', { recursive: true, filter: () => true })
    rmSync(copy, { recursive: true, force: true })
    renameSync(copy + '.tmp', copy)
    writeFileSync(copy + '.for', want + '\n')
  } catch (e) {
    throw Object.assign(new DatabaseStartError(`Your data could not be copied before the upgrade: ${reason(e)} Nothing was changed. Free some disk space and start again.`), { builtin: true })
  }
}

/**
 * Picks the database and opens the platform on it. A saved database that cannot be used stops the start: falling back to
 * the built-in one would look like lost data and would run its old schedules again.
 */
export async function openOnChosenDatabase<P>(o: { dataDir: string; env: NodeJS.ProcessEnv; postgres?: PostgresAccess; /** Copy the built-in database aside before an upgrade (the desktop app). */ keepCopy?: boolean }, open: (database: { database?: DatabaseRoot; databaseUrl?: string; executionKeyFile?: string }) => Promise<P>) {
  const setting = new DatabaseSetting(o.dataDir, o.env.JIFFY_VAULT_KEY)
  const fromEnv = o.env.DATABASE_URL || undefined
  const saved = fromEnv ? undefined : await setting.saved()
  const url = fromEnv ?? saved
  const use: DatabaseUse = { setting, url, source: fromEnv ? 'environment' : saved ? 'saved' : 'builtin', folder: join(o.dataDir, 'platform', 'db'), connect: o.postgres?.connect }
  let opened: DatabaseRoot | undefined
  const keep = o.keepCopy && use.source === 'builtin'
  if (keep) copyBeforeUpgrade(o.dataDir, use.folder)
  try {
    if (saved) await reachPostgres(saved, { connect: o.postgres?.connect })
    if (url && o.postgres?.open) opened = await o.postgres.open(url)
    // a database chosen on the screen has no environment to put a key in: the key file of the built-in one serves it too
    const executionKeyFile = saved ? use.folder + '.execution-key' : undefined
    const platform = await open({ ...(opened ? { database: opened } : { databaseUrl: url }), executionKeyFile })
    if (keep && existsSync(use.folder)) writeFileSync(join(use.folder, SCHEMA_FILE), schemaOfThisVersion() + '\n')
    return { platform, use, close: async () => void (await opened?.close()) }
  } catch (e) {
    if (saved) throw startError(setting, saved, e)
    if (fromEnv) throw envError(fromEnv, e)
    if (e instanceof NewerDatabaseError || e instanceof ExecutionKeyError) throw Object.assign(new DatabaseStartError(e.message), { builtin: true })
    if (keep && existsSync(upgradeCopyDir(o.dataDir))) throw Object.assign(new DatabaseStartError(`The database could not be opened: ${reason(e)} A copy from before the last upgrade is in ${upgradeCopyDir(o.dataDir)}.`), { builtin: true })
    throw e
  }
}
