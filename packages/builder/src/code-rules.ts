import { existsSync, readFileSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { COMPONENT_KINDS, type ComponentDef } from '@ap/core'
import { importComponent } from './client.ts'
import { HOST_NAME } from './component-loader.ts'

/**
 * The code rules of a component, checked by reading the code, before any of it runs: it imports only what components
 * may use and its own files, and it leaves the network, the file system and process.env to the ports it is given.
 *
 * They catch mistakes and shortcuts. They are not a security boundary: code written to hide what it does can pass.
 */

export interface RuleBreak {
  /** Relative to `base`, with forward slashes. */
  file: string
  text: string
  /** The file is not valid code, so nothing in it could be checked. It cannot run either. */
  unreadable?: boolean
}

const NETWORK = 'does its own network access. Use a named connection (ctx.connections) or a tool (ctx.tools)'
const RUNS_TEXT = 'runs text as code'
const GLOBAL = 'reaches into the global object. A component uses only what it imports and what ctx gives it'

/** Names that must not be used where the file does not declare them itself. */
const GLOBALS: Record<string, string> = {
  process: 'uses process (process.env included). Settings come from config, and outside systems from ctx.connections',
  fetch: `uses fetch: it ${NETWORK}`,
  WebSocket: `uses WebSocket: it ${NETWORK}`,
  XMLHttpRequest: `uses XMLHttpRequest: it ${NETWORK}`,
  EventSource: `uses EventSource: it ${NETWORK}`,
  require: 'uses require. Use a plain import at the top of the file',
  eval: `uses eval, which ${RUNS_TEXT}`,
  Function: `uses Function, which ${RUNS_TEXT}`,
  globalThis: `uses globalThis: it ${GLOBAL}`,
  global: `uses global: it ${GLOBAL}`,
  self: `uses self: it ${GLOBAL}`,
}
const MARK = '__ap_rule_'
const define = Object.fromEntries(Object.keys(GLOBALS).map((n) => [n, MARK + n]))
/** `x instanceof Function` is fine; only calling it runs text. */
const used = (name: string) => new RegExp(`\\b${MARK}${name}\\b${name === 'Function' ? '\\s*\\(' : ''}`)

const CODE = /\.[cm]?[jt]sx?$/
export const isCodeFile = (p: string) => CODE.test(p)

function importBreak(spec: string): string {
  const module = isBuiltin(spec) || spec.startsWith('node:') ? spec.replace(/^node:/, '').split('/')[0] : ''
  const why = module === 'fs'
    ? 'it does its own file access. Use ctx.documents'
    : ['http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns'].includes(module)
      ? `it ${NETWORK}`
      : 'components may import zod, @ap/core, @ap/components, @ap/ports and their own files, nothing else'
  return `imports "${spec}": ${why}`
}

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep)

/** The code file a relative import means, or undefined (a data file, or nothing: the type check and the loader say so). */
function target(base: string): string | undefined {
  const asTs = base.replace(/\.js$/, '.ts')
  const tries = [base, asTs, ...['.ts', '.tsx', '.js', '.jsx'].map((e) => base + e), join(base, 'index.ts'), join(base, 'index.js')]
  return tries.find((p) => isCodeFile(p) && existsSync(p) && statSync(p).isFile())
}

/** What one file imports and which of the forbidden names it uses. esbuild reads it, so comments and strings do not count. */
async function read(file: string): Promise<{ imports: string[]; breaks: string[]; unreadable?: boolean }> {
  const esbuild = await import('esbuild')
  const ext = extname(file).replace(/^\.[cm]/, '.').slice(1)
  let built
  try {
    built = await esbuild.build({
      stdin: { contents: readFileSync(file, 'utf8'), loader: ext as 'ts' | 'tsx' | 'js' | 'jsx', sourcefile: 'component.' + ext },
      bundle: false, // reads this file only, and never goes looking for what a computed import might mean
      write: false,
      metafile: true,
      format: 'esm',
      logLevel: 'silent',
      tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } }, // an import nothing uses is still an import
      define,
      logOverride: { 'unsupported-dynamic-import': 'warning' },
    })
  } catch (e) {
    const first = (e as { errors?: { text: string }[] }).errors?.[0]?.text
    return { imports: [], breaks: [`cannot be read: ${first ?? (e as Error).message}`], unreadable: true }
  }
  const text = built.outputFiles[0].text
  const breaks = Object.keys(GLOBALS).filter((n) => used(n).test(text)).map((n) => GLOBALS[n])
  if (built.warnings.some((w) => w.id === 'unsupported-dynamic-import')) breaks.push('uses import() with a name worked out while running, so what it loads cannot be checked')
  return { imports: Object.values(built.metafile.outputs).flatMap((o) => o.imports.map((i) => i.path)), breaks }
}

/**
 * Checks `files`, and every code file they import from inside `roots` (the component's folder and the shared shapes).
 * A relative import that leaves those folders breaks a rule.
 */
export async function codeRuleBreaks(o: { files: string[]; roots: string[]; base: string }): Promise<RuleBreak[]> {
  const roots = o.roots.map((r) => resolve(r))
  const todo = o.files.map((f) => resolve(f))
  const seen = new Set<string>()
  const out: RuleBreak[] = []
  for (let file = todo.shift(); file; file = todo.shift()) {
    if (seen.has(file)) continue
    seen.add(file)
    const found = await read(file)
    for (const spec of found.imports) {
      if (HOST_NAME.test(spec)) continue
      if (!spec.startsWith('.')) found.breaks.push(importBreak(spec))
      else {
        const to = resolve(dirname(file), spec)
        if (!roots.some((r) => inside(r, to))) found.breaks.push(`imports "${spec}", which is outside the component's folder. A component never imports another component; shared data shapes are in schemas/`)
        else {
          const next = target(to)
          if (next) todo.push(next)
        }
      }
    }
    const name = relative(o.base, file).split(sep).join('/')
    out.push(...[...new Set(found.breaks)].map((text) => ({ file: name, text, ...(found.unreadable ? { unreadable: true } : {}) })))
  }
  return out
}

/** Why the platform could not use this file as the component `name`, or undefined. Runs the module: check the rules first. */
export async function notLoadable(file: string, name: string): Promise<string | undefined> {
  try {
    const def = (await importComponent(file)).default as Partial<ComponentDef> | undefined
    if (!def || typeof def.run !== 'function' || !def.config?.safeParse || !def.input?.safeParse || !def.output?.safeParse) return 'does not default-export defineComponent({...}) with config, input, output and run'
    if (def.name !== name) return `the component is named "${def.name}" but its folder says "${name}"`
    if (!COMPONENT_KINDS.includes(def.kind!)) return `"${def.kind}" is not a kind of box`
  } catch (e) {
    return `does not load: ${(e as Error).message}`
  }
  return undefined
}
