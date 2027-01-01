import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ChatApiProvider, LocalModels, ProviderRegistry, ScriptedProvider, SettingsStore, type AiProvider } from '@ap/ai-providers'
import * as zodNs from 'zod'
import * as coreNs from '@ap/core'
import * as portsNs from '@ap/ports'
import * as componentsNs from '@ap/components'
import { BuildManager, InterviewStore, ProjectRegistry, catalogOf, closeBoxes, codeHere, esbuildImporter, isolatedCode, isolatedImporter, limitsFrom, preflight, registerHostModules, setComponentImporter, type LoadReport, type SdkSources } from '@ap/builder'
import { combinedFakeModel, createPlatform, createSealer, EnvVault, FileVault, LayeredVault, prepareGuest, registerDemoSystems, restoreStandIns, seedOrderIntake, type Platform } from '@ap/control-api'
import type { FetchFn } from '@ap/connectors'
import type { BlueprintRegistry } from '@ap/blueprints'
import { Licence, type LicenceSeller } from './licence.ts'
import { ProjectManager } from './projects.ts'
import { chosenModel } from './run-with.ts'
import { openOnChosenDatabase, type DatabaseUse, type PostgresAccess } from './database.ts'
import { systemLauncher, type Launcher } from './launcher.ts'
import { platformStep } from './step-source.ts'
import { blueprintComponents, blueprints as allBlueprints, createBlueprintRegistry } from '../../../blueprints/index.ts'

export const DEMO_TENANT = 'demo-shop'

/** Where blueprint stand-in systems (fake ERPs) keep their data, beside the platform database. */
export const standInsDir = (dataDir: string) => join(dataDir, 'platform', 'stand-ins')

/** The Anthropic key the owner saved in AI settings, out of the encrypted vault. */
export async function savedAnthropicKey(vault: FileVault): Promise<string | undefined> {
  const saved = await vault.get('anthropic')
  return saved ? (JSON.parse(saved) as { apiKey?: string }).apiKey : undefined
}

export interface ConsoleContext {
  p: Platform
  tenant: string
  repoRoot: string
  dataDir: string
  /** Where the stand-in systems of the samples keep what was written to them. Not set when nothing is kept (tests). */
  standInsDir?: string
  /** Which database this run is on, and where the choice for the next start is kept. */
  database: DatabaseUse
  /** The paid licence of this computer. Only in the desktop app, and only when it was told who sells it. */
  licence?: Licence
  /** The folder the workspaces live in: `<project>/clients` in the desktop app, the repository's `clients` otherwise. Throws NoProjectError when no project is open. */
  readonly clientsDir: string
  /** The project folder, and the app's per project data (interviews, builds, run index). */
  projects: ProjectManager
  /** Where this project's interviews, working copies and scratch live. Under `dataDir/projects/KEY` in the desktop app. */
  readonly projectData: string
  env: NodeJS.ProcessEnv
  /** Whether the boxes of client folders run in processes of their own. */
  boxIsolation: boolean
  settings: SettingsStore
  /** Secrets typed into the Connectors screen: an encrypted file under the data folder, outside git. Environment variables are looked at first. */
  vault: FileVault
  /** API credentials stay separate from user-defined connector secret references. */
  aiVault: FileVault
  /** The Anthropic key saved in AI settings. */
  savedKey: () => Promise<string | undefined>
  providers: ProviderRegistry
  /** Claude Code and Codex as models for runs. Only on the owner's own computer. */
  local?: LocalModels
  /** Replaces the network for model servers (tests answer from a stand-in). */
  modelFetch?: typeof fetch
  readonly interviews: InterviewStore
  /** Sources of the shared component library, shown read only in the Code tab and as examples to a build. */
  librarySrc: string
  /** Opens the project folder and Claude Code on this machine (a stand-in in tests). */
  launcher: Launcher
  /** One build manager per workspace: its client folders are clients/<workspace>/. */
  buildsFor: (tenant: string) => BuildManager
  blueprints: BlueprintRegistry
  /** The components a workspace may use: the platform's own and the ones built in its client folders. */
  catalog: (tenant: string) => ReturnType<typeof catalogOf>
  /** The platform's own components (library and blueprints), without any built in a client folder. Generate uses only these, so accepting a Build never changes what a spec generates. */
  baseCatalog: () => ReturnType<typeof catalogOf>
  close: () => Promise<void>
}

export interface ConsoleOptions {
  repoRoot?: string
  dataDir?: string
  clientsDir?: string
  /** Desktop projects mode: the project the owner opened is the root of the clients folder. Off for `pnpm start`. */
  projects?: { registryFile?: string; sdk?: SdkSources; gitEnv?: NodeJS.ProcessEnv; /** The project to open at start, besides the remembered one. */ open?: string; /** Where a first project is made when there is none to open. */ first?: string }
  /** Replaces the part that opens Explorer and a terminal (tests). */
  launcher?: Launcher
  /** How the type check is run and where the component library sources are (the packaged app has no source checkout). */
  tools?: { tsc?: { command: string; prefixArgs?: string[]; env?: NodeJS.ProcessEnv }; librarySrc?: string }
  /** The port the console will listen on, for the links in mail and Slack messages. Default: PORT, else 8788. */
  port?: number
  /** Who sells the licence, and what to call this computer. Without it there is no Licence screen. */
  licence?: { seller: LicenceSeller; computer: string; fetch?: typeof fetch; now?: () => number }
  /** Keep the database in memory (tests). */
  memory?: boolean
  /** How a Postgres from DATABASE_URL or the Database screen is reached and opened (tests pass stand-ins). */
  postgres?: PostgresAccess
  env?: NodeJS.ProcessEnv
  /** Told which step of the start is under way, so a slow first start can be waited for and shown. */
  onProgress?: (step: string) => void
  /** Copy the built-in database aside before this version upgrades it (the desktop app). */
  keepCopyBeforeUpgrade?: boolean
  /** A script of model replies. Adds a "Scripted replies (testing only)" choice. */
  scriptFile?: string
  /** Replaces the network for connections (tests answer from a stand-in). */
  connectorFetch?: FetchFn
  extraProviders?: AiProvider[]
  providerOverrides?: ConstructorParameters<typeof ProviderRegistry>[0]['overrides']
  /** The AI providers to offer. Default: all. */
  onlyProviders?: ConstructorParameters<typeof ProviderRegistry>[0]['only']
  anthropicBaseUrl?: string
  modelFetch?: typeof fetch
  /**
   * Let workflow runs use the Claude Code and Codex of the person at this computer. Off unless the caller says so, and only
   * the two programs that serve one person on 127.0.0.1 do (`onOwnComputer`): never a server that others reach.
   */
  localPrograms?: boolean
  claude?: { command?: string; prefixArgs?: string[]; passEnv?: RegExp[] }
  codex?: { command?: string; prefixArgs?: string[]; passEnv?: RegExp[] }
}

export const defaultRepoRoot = fileURLToPath(new URL('../../../', import.meta.url))

/** Everything the console needs on one machine: the platform with the demo workspace, the AI choices, the interview and build stores. */
/** A client box that did not load is missing from the library: the log says which, and why. */
function logFailedBoxes(log: Platform['log'], report: LoadReport): void {
  for (const f of report.failed) log.warn('a client box could not be loaded, so it is not available', { file: f.file, error: f.error })
}

export async function createConsoleContext(o: ConsoleOptions = {}): Promise<ConsoleContext> {
  const repoRoot = o.repoRoot ?? defaultRepoRoot
  const dataDir = o.dataDir ?? join(repoRoot, '.data', 'console')
  const fixedClientsDir = o.clientsDir ?? join(repoRoot, 'clients')
  mkdirSync(dataDir, { recursive: true })
  if (!o.projects) mkdirSync(fixedClientsDir, { recursive: true })
  const env = o.env ?? process.env

  if (!o.memory) mkdirSync(join(dataDir, 'platform'), { recursive: true })
  // every blueprint's boxes and stand-in model are part of the platform, so a blueprint-based workflow compiles in any workspace
  const components = blueprintComponents()
  // links in invitation and reset mail point at this console
  const here = env.AP_CONSOLE_URL || `http://127.0.0.1:${o.port ?? env.PORT ?? 8788}`
  const vault = new FileVault({ file: join(dataDir, 'vault.enc.json'), keyFile: join(dataDir, 'vault.key'), passphrase: env.JIFFY_VAULT_KEY })
  const aiVault = new FileVault({ file: join(dataDir, 'ai-keys.enc.json'), keyFile: join(dataDir, 'ai-keys.key'), passphrase: env.JIFFY_VAULT_KEY })
  // a client folder's boxes run in their own processes (packages/builder/src/isolation), in the desktop app as well, and
  // so do the ones a deployment carries
  const isolate = env.AP_BOX_ISOLATION !== 'off'
  preflight() // also takes the server's own node option out of what the programs it starts inherit
  const cacheDir = join(dataDir, 'component-cache')
  const sdk = o.projects?.sdk ?? { root: defaultRepoRoot, zodDir: join(defaultRepoRoot, 'node_modules', 'zod') }
  const isolation = { repoRoot: sdk.root, zodDir: sdk.zodDir, cacheDir, limits: limitsFrom(env) }
  // with isolation off, client code is compiled here and uses this process's own zod and platform (one copy of each)
  if (!isolate) registerHostModules({ zod: zodNs, '@ap/core': coreNs, '@ap/ports': portsNs, '@ap/components': componentsNs })
  const settings = new SettingsStore(join(dataDir, 'settings.json'))
  const local = o.localPrograms ? new LocalModels({ settings, env, claude: o.claude, codex: o.codex }) : undefined
  o.onProgress?.('Setting up the database')
  // DATABASE_URL, else the database saved on the Database screen, else the built-in one
  const chosen = await openOnChosenDatabase({ dataDir, env, postgres: o.postgres, keepCopy: o.keepCopyBeforeUpgrade }, (database) => createPlatform({
    ...database,
    extraProviders: local?.providers,
    runWith: (tenant) => chosenModel(settings, tenant, !!local),
    savedAnthropicKey: () => savedAnthropicKey(aiVault),
    modelFetch: o.modelFetch,
    savedChatKey: async (id) => {
      const saved = await aiVault.get(id)
      return saved ? JSON.parse(saved) : undefined
    },
    vault: new LayeredVault([new EnvVault(env), vault]),
    // two-step sign-in secrets: AP_ACCOUNT_KEY when set (needed with a shared database), else a key file in the data folder
    sealer: createSealer({ passphrase: env.AP_ACCOUNT_KEY, keyFile: join(dataDir, 'account.key') }),
    connectorFetch: o.connectorFetch,
    consoleUrl: here,
    publicUrl: here,
    components,
    codeLoader: isolate ? isolatedCode(isolation) : codeHere({ cacheDir }),
    fakeModel: combinedFakeModel(allBlueprints.map((b) => b.fakeModel)),
    // a busy model provider is waited out twice (0.5 s, then 1 s) before its fallback; every try counts for the breaker
    modelRetries: { retries: 2, backoffMs: 500 },
    dataDir: o.memory ? undefined : join(dataDir, 'platform', 'db'),
    documentsDir: o.memory ? undefined : join(dataDir, 'platform', 'files'),
    env,
  }))
  const p = chosen.platform
  o.onProgress?.('Loading the sample workspace')
  const seeded = (await p.services.admin.tenants()).some((t: any) => t.id === DEMO_TENANT)
  if (!seeded) await seedOrderIntake(p, DEMO_TENANT)
  else await registerDemoSystems(p) // the stand-in ERP lives in this process, so a restart registers it again
  await prepareGuest(p)
  // blueprints whose stand-in systems keep their data on disk register them again for every workspace they were set up in
  const standIns = o.memory ? undefined : standInsDir(dataDir)
  for (const t of await p.services.admin.tenants()) for (const b of allBlueprints) if (b.restore) await b.restore(p, t.id, { dataDir: standIns })
  // the others are made again when a run asks for them
  restoreStandIns(p, allBlueprints)

  // older versions kept the Anthropic key in settings.json in plain text: move it to the vault, and only then remove it
  const plain = settings.read().anthropicApiKey
  if (plain) {
    try {
      await aiVault.set('anthropic', JSON.stringify({ apiKey: plain }))
      settings.update({ anthropicApiKey: undefined })
    } catch (e) {
      p.log.warn('the saved Anthropic key could not be moved to the encrypted vault, so it is still in settings.json', { error: e })
    }
  }
  const extra: AiProvider[] = [
    ...p.chatProviders.map((api) => new ChatApiProvider(api, () => settings.read()[`${api.id}Model`], o.modelFetch)),
    ...(o.extraProviders ?? []),
  ]
  if (o.scriptFile && existsSync(o.scriptFile)) extra.push(new ScriptedProvider(JSON.parse(readFileSync(o.scriptFile, 'utf8'))))
  const providers = new ProviderRegistry({ settings, env, extra, overrides: o.providerOverrides, only: o.onlyProviders, anthropicBaseUrl: o.anthropicBaseUrl, anthropicFetch: o.modelFetch, savedAnthropicKey: () => savedAnthropicKey(aiVault), claude: o.claude, codex: o.codex })

  const catalog = (tenant?: string) => catalogOf(tenant ? p.registry.scoped(tenant) : p.registry)
  const baseNames = new Set(p.registry.list().map((d) => d.name))
  // no workspace's own boxes: the registry itself holds only the platform's
  const baseCatalog = () => catalogOf(p.registry).filter((e) => baseNames.has(e.name))
  const projects = new ProjectManager({
    enabled: !!o.projects,
    fixedClientsDir,
    dataDir,
    registry: new ProjectRegistry(o.projects?.registryFile ?? join(dataDir, 'projects.json')),
    sdk: o.projects?.sdk ?? { root: repoRoot, zodDir: join(repoRoot, 'node_modules', 'zod') },
    components: p.registry,
    onLoaded: (report) => logFailedBoxes(p.log, report),
    gitEnv: o.projects?.gitEnv,
  })
  if (!isolate) p.log.warn('box isolation is off: the code of client boxes runs inside the server process, with its secrets and files')
  // from any folder: a desktop project, or a JIFFY_CLIENTS_DIR outside the repository, has no node_modules
  setComponentImporter(isolate ? isolatedImporter(isolation) : esbuildImporter({ cacheDir }))
  const blueprints = createBlueprintRegistry()
  const librarySrc = o.tools?.librarySrc ?? join(repoRoot, 'packages', 'components', 'src')
  const buildManagers = new Map<string, BuildManager>()
  const buildsFor = (tenant: string) => {
    const root = projects.root()
    const k = `${projects.tag() ?? ''}|${tenant}`
    let b = buildManagers.get(k)
    if (!b) {
      const cdir = projects.clientsDir()
      mkdirSync(join(cdir, tenant), { recursive: true })
      b = new BuildManager({
        repoRoot,
        clientsDir: join(cdir, tenant),
        dataDir: join(projects.dataDir(), 'tenants', tenant),
        registry: p.registry.scoped(tenant),
        catalog: catalog(tenant),
        librarySrc,
        stepSource: (use) => platformStep({ librarySrc, blueprints }, use)?.file,
        // a project type-checks against its own vendored SDK, with no internet and no global install
        ...(root ? { tsconfigBase: join(root, '.jiffy', 'sdk', 'tsconfig.base.json') } : {}),
        ...(o.tools?.tsc ? { tsc: o.tools.tsc } : {}),
      })
      buildManagers.set(k, b)
    }
    return b
  }
  const interviewStores = new Map<string, InterviewStore>()
  const interviewsNow = () => {
    const d = join(projects.dataDir(), 'interviews')
    let i = interviewStores.get(d)
    if (!i) interviewStores.set(d, (i = new InterviewStore(d)))
    return i
  }
  o.onProgress?.('Loading your projects')
  if (o.projects) {
    // the project that was open last time (or the one asked for) is opened again; its components load with it
    await projects.restore()
    if (o.projects.open) await projects.open(o.projects.open)
    if (o.projects.first) await projects.openAny(o.projects.first)
  } else {
    // accepted client components of every workspace are loaded again on start
    await projects.loadComponents()
  }
  void providers.readiness().catch(() => {}) // warm the readiness check so the first screen is quick

  return {
    modelFetch: o.modelFetch, p, env, boxIsolation: isolate, vault, aiVault, savedKey: () => savedAnthropicKey(aiVault), tenant: DEMO_TENANT, repoRoot, dataDir, standInsDir: standIns, librarySrc, launcher: o.launcher ?? systemLauncher, settings, providers, local, projects, buildsFor, blueprints, catalog, baseCatalog, database: chosen.use, licence: o.licence && new Licence({ ...o.licence, dataDir, passphrase: env.JIFFY_VAULT_KEY }), close: async () => { await p.close(); closeBoxes(); await chosen.close() },
    get clientsDir() { return projects.clientsDir() },
    get projectData() { return projects.dataDir() },
    get interviews() { return interviewsNow() },
  }
}

export interface FirstOwner {
  email: string
  /** Only set when the password was generated just now (a password given in the environment is never echoed). It is never stored in clear. */
  password?: string
  created: boolean
}

/** The first owner of a new installation, and the name it had before. */
const NEW_OWNER = 'owner@codehands.local'
const OLD_OWNER = 'owner@jiffy.local'

/**
 * First start on a machine: makes one agency owner so there is someone to sign in as. The password comes from
 * JIFFY_OWNER_PASSWORD, else it is generated and shown once. Later starts leave the accounts alone.
 */
export async function ensureFirstOwner(c: ConsoleContext, o: { email?: string; password?: string; /** Desktop mode: nobody types this password, so it is not saved to a file. */ desktop?: boolean } = {}): Promise<FirstOwner> {
  const chosen = o.email ?? c.env.JIFFY_OWNER_EMAIL
  const n = Number((await c.p.root.query('select count(*)::int as n from users'))[0].n)
  // the desktop app signs in with the address returned here, so a machine that was set up under the old name keeps it
  if (n > 0) return { email: chosen ?? ((await c.p.accounts.userByEmail(OLD_OWNER)) ? OLD_OWNER : NEW_OWNER), created: false }
  const email = chosen ?? NEW_OWNER
  const given = o.password ?? c.env.JIFFY_OWNER_PASSWORD
  // a generated password can by chance trip the password rules (it may not contain the email name): draw another
  for (let attempt = 0; ; attempt++) {
    const password = given ?? randomBytes(12).toString('base64url')
    try {
      await c.p.accounts.createUser({ email, name: 'Owner', password, role: 'agency-owner' }, { onlyIfEmpty: true, actor: 'first start' })
      if (!given && !o.desktop) saveFirstLogin(c.dataDir, email, password)
      return { email, ...(given ? {} : { password }), created: true }
    } catch (e) {
      if (given || attempt > 5 || (e as { code?: string }).code !== 'weak_password') throw e
    }
  }
}

export const FIRST_LOGIN_FILE = 'first-login.txt'

/** The generated first password is kept in a file outside git (mode 600) until the owner changes it. */
export function saveFirstLogin(dataDir: string, email: string, password: string): string | undefined {
  const f = join(dataDir, FIRST_LOGIN_FILE)
  try {
    writeFileSync(f, email + String.fromCharCode(10) + password + String.fromCharCode(10), { mode: 0o600 })
    return f
  } catch {
    return undefined
  }
}

export function readFirstLogin(dataDir: string): { email: string; password: string } | undefined {
  try {
    const [email, password] = readFileSync(join(dataDir, FIRST_LOGIN_FILE), "utf8").split(String.fromCharCode(10)).map((l) => l.trim())
    return email && password ? { email, password } : undefined
  } catch {
    return undefined
  }
}

/**
 * Is the generated first password still the owner's password? When it is not (changed, or reset), the file is deleted:
 * it would otherwise hold an old secret for no reason. Returns whether the owner still has to change it.
 */
export async function firstLoginPending(c: ConsoleContext): Promise<{ pending: boolean; email?: string }> {
  const f = readFirstLogin(c.dataDir)
  if (!f) return { pending: false }
  if (await c.p.accounts.passwordMatches(f.email, f.password)) return { pending: true, email: f.email }
  rmSync(join(c.dataDir, FIRST_LOGIN_FILE), { force: true })
  return { pending: false }
}
