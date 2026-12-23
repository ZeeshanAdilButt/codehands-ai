import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { FileVault, maskConnectionString, reachPostgres, type ProbeConnect } from '@ap/control-api'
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
export class DatabaseStartError extends Error {}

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
    `The saved database ${maskConnectionString(url)} could not be used: ${(why as Error).message.replace(/\.?$/, '.')} Nothing was switched. To start on the built-in database again, delete ${setting.file}. To use another Postgres, set DATABASE_URL.`,
  )

/**
 * Picks the database and opens the platform on it. A saved database that cannot be used stops the start: falling back to
 * the built-in one would look like lost data and would run its old schedules again.
 */
export async function openOnChosenDatabase<P>(o: { dataDir: string; env: NodeJS.ProcessEnv; postgres?: PostgresAccess }, open: (database: { database?: DatabaseRoot; databaseUrl?: string }) => Promise<P>) {
  const setting = new DatabaseSetting(o.dataDir, o.env.JIFFY_VAULT_KEY)
  const fromEnv = o.env.DATABASE_URL || undefined
  const saved = fromEnv ? undefined : await setting.saved()
  const url = fromEnv ?? saved
  const use: DatabaseUse = { setting, url, source: fromEnv ? 'environment' : saved ? 'saved' : 'builtin', folder: join(o.dataDir, 'platform', 'db'), connect: o.postgres?.connect }
  let opened: DatabaseRoot | undefined
  try {
    if (saved) await reachPostgres(saved, { connect: o.postgres?.connect })
    if (url && o.postgres?.open) opened = await o.postgres.open(url)
    const platform = await open(opened ? { database: opened } : { databaseUrl: url })
    return { platform, use, close: async () => void (await opened?.close()) }
  } catch (e) {
    if (saved) throw startError(setting, saved, e)
    throw e
  }
}
