import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/**
 * The vendored SDK: the few source files a component needs to type-check and test on its own, copied into the project
 * as `.jiffy/sdk/`. With it, `Build it`, the checks and a plain `tsc` all work with no internet and no global install.
 * The files come from the same packages the platform runs (`core`, `ports`, `components`), so a component that
 * type-checks here is written against the real contract.
 */
export const SDK_VERSION = '1'

/** Source files of the SDK, relative to a root that has `packages/` (the repository, or the app's `sdk-src` folder). */
export const SDK_SOURCES: { from: string; to: string }[] = [
  { from: 'packages/core/src/component.ts', to: 'core/component.ts' },
  { from: 'packages/core/src/errors.ts', to: 'core/errors.ts' },
  { from: 'packages/core/src/events.ts', to: 'core/events.ts' },
  { from: 'packages/core/src/models.ts', to: 'core/models.ts' },
  { from: 'packages/core/src/paths.ts', to: 'core/paths.ts' },
  { from: 'packages/ports/src/index.ts', to: 'ports/index.ts' },
  { from: 'packages/ports/src/documents.ts', to: 'ports/documents.ts' },
  { from: 'packages/ports/src/mail.ts', to: 'ports/mail.ts' },
  // the ports' index exports the shapes of a chat assistant, so the copy needs the file
  { from: 'packages/ports/src/assistants.ts', to: 'ports/assistants.ts' },
  { from: 'packages/components/src/define.ts', to: 'components/define.ts' },
  { from: 'packages/components/src/schemas.ts', to: 'components/schemas.ts' },
]

const CORE_INDEX = ['component', 'errors', 'events', 'models', 'paths'].map((n) => `export * from './${n}.ts'`).join('\n') + '\n'
const COMPONENTS_INDEX = `export * from './define.ts'\nexport * from './schemas.ts'\nexport * from './testing.ts'\n`

/**
 * Test helpers a component author can import in a test or a script: run a component with a stand-in context.
 * `ctx` is a stand-in too: anything the component asks of it that you did not provide throws a clear error.
 */
export const TESTING_TS = `import type { ComponentDef } from '@ap/core'

/** What a component returned: the output, and the exit it took (\`default\` unless it called \`exit\`). */
export interface RunResult<O> {
  output: O
  port: string
}

/**
 * Runs a component the way the platform does, minus the harness: the config and the input are checked against the
 * component's own shapes first. Give \`ctx\` the parts of the context the component uses (for example a fake \`model\`).
 */
export async function runComponent<C, I, O>(
  def: ComponentDef<C, I, O, any>,
  args: { input: unknown; config?: unknown; ctx?: Record<string, unknown> },
): Promise<RunResult<O>> {
  const config = def.config.parse(args.config ?? {})
  const input = def.input.parse(args.input)
  const ctx = new Proxy(args.ctx ?? {}, {
    get: (t, k) => {
      if (k in t) return (t as Record<string | symbol, unknown>)[k]
      throw new Error(\`This component asked for ctx.\${String(k)}, which the test did not provide.\`)
    },
  })
  const r: any = await def.run({ input, config, ctx })
  const hasPort = !!r && typeof r === 'object' && '$port' in r && 'output' in r
  const output = def.output.parse(hasPort ? r.output : r) as O
  return { output, port: hasPort ? String(r.$port) : 'default' }
}
`

/** Declarations for the one Node module the shared shapes touch, so the SDK needs no @types/node. */
const SHIMS_D_TS = `// Keeps the SDK free of @types/node. Add the real types to your own tsconfig if a component needs Node.\ndeclare const process: { env: Record<string, string | undefined> }\n`

export const SDK_TSCONFIG = {
  compilerOptions: {
    target: 'ES2022',
    module: 'ESNext',
    moduleResolution: 'Bundler',
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    esModuleInterop: true,
    resolveJsonModule: true,
    allowImportingTsExtensions: true,
    types: [] as string[],
    paths: {
      '@ap/core': ['./core/index.ts'],
      '@ap/ports': ['./ports/index.ts'],
      '@ap/components': ['./components/index.ts'],
      zod: ['./node_modules/zod'],
    },
  },
}

/** Files of the SDK that must exist for it to be usable. */
const REQUIRED = ['VERSION', 'tsconfig.base.json', 'core/index.ts', 'components/index.ts', 'components/testing.ts', 'node_modules/zod/package.json']

export function sdkIsCurrent(projectRoot: string): boolean {
  const dir = join(projectRoot, '.jiffy', 'sdk')
  return REQUIRED.every((f) => existsSync(join(dir, f))) && readFileSync(join(dir, 'VERSION'), 'utf8').trim() === SDK_VERSION
}

export interface SdkSources {
  /** A root that has `packages/core/src`, ... (the repository, or the app's sdk-src folder). */
  root: string
  /** Folder of the `zod` package to vendor (it holds package.json). */
  zodDir: string
}

/** Writes (or refreshes) `.jiffy/sdk/` in the project. Safe to run again: it replaces the folder. */
export function vendorSdk(projectRoot: string, src: SdkSources) {
  const dir = join(projectRoot, '.jiffy', 'sdk')
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const f of SDK_SOURCES) {
    const from = join(src.root, f.from)
    if (!existsSync(from)) throw new Error(`The SDK source ${f.from} is missing from ${src.root}.`)
    mkdirSync(dirname(join(dir, f.to)), { recursive: true })
    let text = readFileSync(from, 'utf8').replace(/\r\n/g, '\n')
    if (f.to === 'ports/index.ts') text = text.replace(/^export \* from '\.\/(?:recording|state|child-env|waits|messages|called-runs|model-files|assistants)\.ts'\n?/gm, '')
    writeFileSync(join(dir, f.to), text)
  }
  writeFileSync(join(dir, 'core', 'index.ts'), CORE_INDEX)
  writeFileSync(join(dir, 'components', 'index.ts'), COMPONENTS_INDEX)
  writeFileSync(join(dir, 'components', 'testing.ts'), TESTING_TS)
  writeFileSync(join(dir, 'shims.d.ts'), SHIMS_D_TS)
  writeFileSync(join(dir, 'tsconfig.base.json'), JSON.stringify(SDK_TSCONFIG, null, 2) + '\n')
  mkdirSync(join(dir, 'node_modules'), { recursive: true })
  // without a filter, Node 22 on Windows copies to a garbled folder when the path is not plain ASCII
  cpSync(src.zodDir, join(dir, 'node_modules', 'zod'), { recursive: true, dereference: true, filter: () => true })
  writeFileSync(
    join(dir, 'README.md'),
    'The Code Hands AI SDK, vendored so this project type-checks and tests with no internet and no global install.\nIt is a copy of the platform\'s component contract (`@ap/core`, `@ap/ports`, `@ap/components`) and of `zod`.\nCode Hands AI refreshes it when it is out of date. Do not edit it by hand. `node_modules/` here is not committed.\n',
  )
  writeFileSync(join(dir, 'VERSION'), SDK_VERSION + '\n')
}
