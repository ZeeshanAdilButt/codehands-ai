import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { GitError, gitCommitAll, gitIdentity, gitInit, gitInstalled, gitStatus, setRepoIdentity, validIdentity, type GitEnv, type Identity } from './git.ts'
import { sdkIsCurrent, vendorSdk, type SdkSources } from './sdk.ts'

/** The file that marks a folder as a Code Hands AI project. */
export const PROJECT_FILE = 'jiffy.project.json'

export interface ProjectMeta {
  name: string
  /** Version of the project layout. */
  layout: 1
  createdAt: string
  /** A blueprint id Ask AI starts from by default in this project. */
  blueprint?: string
}

export function projectSlug(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
}

export function readProject(root: string): ProjectMeta | undefined {
  try {
    const m = JSON.parse(readFileSync(join(root, PROJECT_FILE), 'utf8')) as ProjectMeta
    return m && typeof m.name === 'string' ? m : undefined
  } catch {
    return undefined
  }
}

const L = (...lines: string[]) => lines.join('\n') + '\n'

export const GITIGNORE = L(
  '# Code Hands AI project',
  '# Documents a workflow reads or makes stay out of git. Runs keep theirs in the data of the app, not in this folder.',
  '# The sample files that the tests of a workflow use do belong here.',
  ...['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'zip'].map((x) => `*.${x}`),
  '!**/fixtures/**',
  '',
  '# Local data, the encrypted vault and anything secret never goes into git.',
  '.data/',
  '.jiffy/tmp/',
  '.jiffy/sdk/node_modules/',
  'vault.enc.json',
  'vault.key',
  'first-login.txt',
  'secrets/',
  '*.pem',
  '*.key',
  '.env',
  '.env.*',
  '!.env.example',
  'node_modules/',
  '*.log',
  '.DS_Store',
  'Thumbs.db',
)

export function readmeText(name: string, blueprint?: string): string {
  return L(
    `# ${name}`,
    '',
    'A Code Hands AI project: the workflows, data shapes, prompts, tests and components built for one set of clients.',
    '',
    '## Layout',
    '',
    '| Path | What it is |',
    '| --- | --- |',
    '| `clients/WORKSPACE/NAME/` | One workflow. `workflow.yaml`, `schemas/`, `prompts/`, `tests/`, `components/`, `connections.yaml`, `README.md` |',
    '| `jiffy.project.json` | Marks this folder as a Code Hands AI project |',
    '| `.jiffy/sdk/` | A copy of the component contract and `zod`, so type checks and tests run with no internet |',
    '| `tsconfig.json` | Type check settings for the components |',
    '',
    ...(blueprint ? [`Ask AI starts from the \`${blueprint}\` blueprint in this project unless you pick another.`, ''] : []),
    '## Work on it',
    '',
    '1. Open this folder in Code Hands AI (Projects, Open existing project).',
    '2. Ask AI: describe a process and answer the questions. The files appear under `clients/`.',
    '3. Build it: writes the boxes the library lacks, in a copy, and shows the diff and the checks. Accept writes them here.',
    '4. Commit these changes: commits the accepted files under your own git identity. Nothing is pushed until you press Push.',
    '',
    'Run `npx tsc -p tsconfig.json` in this folder to type-check by hand.',
  )
}

export function claudeMdText(name: string): string {
  return L(
    `# ${name}: how this project works`,
    '',
    'This is a Code Hands AI project. Workflows are folders of plain files that the Code Hands AI desktop app reads, checks and runs. You may be asked to read them, change them or write the code for one box.',
    '',
    '## Layout',
    '',
    '- `clients/<workspace>/<name>/workflow.yaml`: the boxes, the arrows and what each box receives. One folder per workflow.',
    '- `clients/<workspace>/<name>/schemas/`: shared data shapes, one Zod file each, listed in `schemas/index.ts`.',
    '- `clients/<workspace>/<name>/components/<folder>/<box>/`: one folder per box that needs code. `contract.ts` (Zod `config`, `input`, `output`), `README.md` (what it receives, returns and its exits), `component.ts` (the code), `tests/cases.yaml` (test cases).',
    '- `clients/<workspace>/<name>/prompts/<key>.md`: the first version of each prompt. The live text is kept by the app.',
    '- `clients/<workspace>/<name>/connections.yaml`: connection names and kinds only.',
    '- `clients/<workspace>/<name>/spec.json` and `.jiffy/manifest.json`: what the interview learned, and the hashes of generated files. Do not hand edit them.',
    '- `.jiffy/sdk/`: the vendored component contract and `zod`. Read it, never edit it.',
    '',
    '## Writing a component',
    '',
    '- `component.ts` default-exports `defineComponent({...})` from `@ap/components`. Use the shapes in the box\'s `contract.ts`.',
    '- A component never imports another component, never opens a database or calls an API itself (ask `ctx` for a connection by name), and never knows the rest of the workflow.',
    '- Return a plain object that fits `output`. To leave through a named exit, return `exit(\'port\', output)` from `@ap/core`.',
    '- Test cases live in `tests/cases.yaml`. A case with an object under `expect` is run for real; write more of them.',
    '- Test helper: `import { runComponent } from \'@ap/components\'` runs a component with a stand-in context.',
    '',
    '## Check your work',
    '',
    '- Type check: `npx tsc -p tsconfig.json` in the project root (needs a `tsc`; the Code Hands AI app has its own and runs it for you in Build it).',
    '- Stay inside the folder of the box you were asked to change. Do not edit `workflow.yaml`, `spec.json`, schemas or other boxes unless the task says so.',
    '',
    '## Secrets',
    '',
    'Never write a secret, key, token or password into any file here. Connections name a secret; the app keeps the value in its encrypted vault outside this folder.',
    '',
    '## Git',
    '',
    '- Commit in small steps with a plain message in the owner\'s words, under the owner\'s own git identity.',
    '- Do not add co-author lines or tool credits to commit messages.',
    '- Do not push unless the owner asks. Branch is `main`.',
  )
}

export function projectTsconfig() {
  return JSON.stringify({ extends: './.jiffy/sdk/tsconfig.base.json', compilerOptions: { noEmit: true }, include: ['clients/**/components/**/*.ts', 'clients/**/schemas/**/*.ts'] }, null, 2) + '\n'
}

export interface NewProjectOptions extends GitEnv {
  /** The folder the project folder is made inside, for example Documents\Code Hands AI\projects. */
  location: string
  name: string
  blueprint?: string
  /** The owner's git identity. When it is not given, git config is read; when that is empty too, an error says so. */
  identity?: Partial<Identity>
  sdk: SdkSources
  now?: Date
}

export interface NewProject {
  root: string
  name: string
  commit: { sha: string; files: string[] }
}

/**
 * Makes a project: the folder, `git init` (branch main), the scaffold, the vendored SDK, and a first commit under the
 * owner's own identity. The first commit holds the scaffold and nothing else, and carries no co-author line.
 */
export async function createProject(o: NewProjectOptions): Promise<NewProject> {
  const name = o.name.trim()
  const slug = projectSlug(name)
  if (!slug) throw new GitError('Give the project a name with letters or digits.')
  if (!gitInstalled(o)) throw new GitError('Git is not installed, or it is not on the PATH. Install Git for Windows and start Code Hands AI again.')
  const root = resolve(o.location, slug)
  if (existsSync(root) && readdirSync(root).length) throw new GitError(`The folder ${root} already exists and is not empty. Pick another name or another location.`)
  const id = { ...(await gitIdentity(undefined, o)), ...Object.fromEntries(Object.entries(o.identity ?? {}).filter(([, v]) => !!v)) }
  if (!validIdentity(id)) throw new GitError('Git does not know who you are yet. Give your name and email for the commits.')

  mkdirSync(join(root, 'clients'), { recursive: true })
  const meta: ProjectMeta = { name, layout: 1, createdAt: (o.now ?? new Date()).toISOString(), ...(o.blueprint ? { blueprint: o.blueprint } : {}) }
  writeFileSync(join(root, PROJECT_FILE), JSON.stringify(meta, null, 2) + '\n')
  writeFileSync(join(root, '.gitignore'), GITIGNORE)
  writeFileSync(join(root, 'README.md'), readmeText(name, o.blueprint))
  writeFileSync(join(root, 'CLAUDE.md'), claudeMdText(name))
  writeFileSync(join(root, 'AGENTS.md'), L('# Project instructions', '', 'Read CLAUDE.md for the workflow layout, component contracts and checks before editing.', 'Show the changed files and test results. Only commit or push when the owner asks.'))
  writeFileSync(join(root, 'tsconfig.json'), projectTsconfig())
  writeFileSync(join(root, 'clients', '.gitkeep'), '')
  vendorSdk(root, o.sdk)

  await gitInit(root, o)
  await setRepoIdentity(root, id as Identity, o)
  const c = await gitCommitAll(root, { ...o, message: `Start the ${name} project`, identity: id as Identity })
  return { root, name, commit: { sha: c.sha, files: c.files } }
}

/** Opens an existing project folder: checks the marker, refreshes the vendored SDK when it is missing or old. */
export async function openProject(root: string, o: GitEnv & { sdk: SdkSources }): Promise<{ root: string; meta: ProjectMeta; sdkRefreshed: boolean }> {
  const dir = resolve(root)
  const meta = readProject(dir)
  if (!meta) throw new GitError(`${dir} is not a Code Hands AI project (there is no ${PROJECT_FILE}). Use New project to start one here.`)
  let sdkRefreshed = false
  if (!sdkIsCurrent(dir)) {
    vendorSdk(dir, o.sdk)
    sdkRefreshed = true
  }
  return { root: dir, meta, sdkRefreshed }
}

export const projectName = (root: string) => readProject(root)?.name ?? basename(root)

export { gitStatus }
