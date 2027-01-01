import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { ComponentDef, ComponentRegistry, WorkflowIR } from '@ap/core'
import { parseWorkflowYaml } from '@ap/core'
import { analyzeWorkflow } from '@ap/runtime'
import type { Generated, GeneratedFile } from './generate.ts'
import { contractStubs, withStubs } from './contracts.ts'
import { asGenerated } from './case-file.ts'
import { ASSISTANTS_FILE, KNOWLEDGE_FILE } from './documents-chat.ts'
import { readFileText, writeFileText } from './file-text.ts'
import type { ProcessSpec } from './spec.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const matchesManifest = (text: string, hash: string) => sha(text) === hash || sha(text.replace(/\r\n/g, '\n')) === hash

export const clientSlug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

export interface WriteReport {
  dir: string
  written: string[]
  /** Files the owner edited by hand since the last generation. They are left alone. */
  kept: string[]
  /** Files this Generate took away, because the spec no longer asks for them. Left out when there is none. */
  removed?: string[]
}

/**
 * Files Generate writes only when the spec asks for them. Deploy sets a workspace up from them because they are
 * there, so one the spec no longer asks for is taken away again: else the next Deploy would make the assistant the
 * owner just took out.
 */
const ONLY_WHEN_NEEDED = [KNOWLEDGE_FILE, ASSISTANTS_FILE]

export type WriteStatus = 'new' | 'changed' | 'same' | 'kept'

/**
 * What writing these files into a folder would do to each, without writing: new, changed, the same, or kept because the
 * owner edited it by hand since the last Generate. `writeClientFiles` follows exactly this plan.
 */
export function planWrite(dir: string, files: GeneratedFile[]): { path: string; status: WriteStatus }[] {
  const manifestFile = join(dir, '.jiffy', 'manifest.json')
  const manifest: Record<string, string> = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')) : {}
  return files.map((f) => {
    const full = join(dir, f.path)
    if (!existsSync(full)) return { path: f.path, status: 'new' as const }
    const current = readFileText(full)
    const own = asGenerated(f.path, current)
    if (current === f.content || own === f.content || own.replace(/\r\n/g, '\n') === f.content) return { path: f.path, status: 'same' as const }
    return { path: f.path, status: matchesManifest(own, manifest[f.path]) ? ('changed' as const) : ('kept' as const) }
  })
}

/**
 * Writes generated files into `clients/<name>/`. Files the owner has edited by hand since we last wrote them
 * are kept as they are. Nothing outside the generated list is ever touched (component.ts is never written here),
 * with one exception: `knowledge.yaml` and `assistants.yaml` are removed when the spec no longer asks for them and
 * they are still as Generate wrote them. One the owner changed by hand stays and is named as kept.
 */
export function writeClientFiles(clientsDir: string, client: string, files: GeneratedFile[]): WriteReport {
  const dir = join(clientsDir, clientSlug(client))
  const manifestFile = join(dir, '.jiffy', 'manifest.json')
  const manifest: Record<string, string> = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')) : {}
  const written: string[] = []
  const kept: string[] = []
  const plan = planWrite(dir, files)
  files.forEach((f, i) => {
    const full = join(dir, f.path)
    const { status } = plan[i]
    if (status === 'kept') return void kept.push(f.path)
    manifest[f.path] = sha(f.content)
    if (status === 'same') return
    mkdirSync(dirname(full), { recursive: true })
    writeFileText(full, f.content)
    written.push(f.path)
  })
  const removed: string[] = []
  for (const path of ONLY_WHEN_NEEDED) {
    const full = join(dir, path)
    if (files.some((f) => f.path === path) || !existsSync(full)) continue
    if (manifest[path] && matchesManifest(readFileText(full), manifest[path])) {
      rmSync(full)
      delete manifest[path]
      removed.push(path)
    } else kept.push(path)
  }
  mkdirSync(dirname(manifestFile), { recursive: true })
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n')
  return { dir, written, kept, ...(removed.length ? { removed } : {}) }
}

export function listClientFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n === 'node_modules' || n === '.jiffy') continue
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else out.push(relative(dir, p).replace(/\\/g, '/'))
    }
  }
  if (existsSync(dir)) walk(dir)
  return out.sort()
}

// ---- The compiler check, in plain words ---------------------------------------------------------------------

export interface PlainIssue {
  box?: string
  text: string
  hint?: string
}

export interface CheckResult {
  ok: boolean
  errors: PlainIssue[]
  warnings: PlainIssue[]
  needsCode: { nodeId: string; use: string; label?: string }[]
}

const HINTS: [RegExp, string][] = [
  [/does not take an input called/, 'The box does not have an input with that name. Rename the field or pick another component.'],
  [/may be missing/, 'That value is not always there. Map a value that always exists, or add a fallback with "first".'],
  [/"first" takes paths/, 'Put only paths in "first". For a fixed fallback such as a word, leave it out and let the box use a default.'],
  [/has no exit/, 'Use one of the exits the box really has.'],
  [/goes to two boxes/, 'Each exit can lead to only one box. Use a for-each to run things for many items.'],
  [/exactly one trigger/, 'A workflow starts from one trigger box.'],
  [/config is wrong/, 'A setting of the box does not match what the component accepts.'],
  [/is inside a for-each loop/, 'Read loop results from the for-each box after the loop ends.'],
]

/** The screen calls them steps. What is in quotes is a name, a label or a value of the workflow, and stays as it is. */
const inSteps = (text: string) => text.split(/("[^"]*")/).map((part, i) => (i % 2 ? part : part.replace(/\b([Bb])ox(es)?\b/g, (_, b, es) => `${b === 'B' ? 'S' : 's'}tep${es ? 's' : ''}`))).join('')

/** Rewrites the compiler's messages so they name steps by their labels and say what to do. */
export function plainIssues(messages: string[], ir: WorkflowIR | undefined): PlainIssue[] {
  const label = (id: string) => ir?.nodes[id]?.label ?? id
  return messages.map((m) => {
    const box = /box "([^"]+)"/.exec(m)?.[1] ?? /^edge ([A-Za-z0-9_-]+)/.exec(m)?.[1]
    const text = m.replace(/box "([^"]+)"/g, (_, id) => `the box "${label(id)}" (${id})`).replace(/^(the box)/, (s) => s[0].toUpperCase() + s.slice(1))
    const hint = HINTS.find(([re]) => re.test(m))?.[1]
    return { box, text: inSteps(text), hint: hint && inSteps(hint) }
  })
}

export function readClientIr(clientsDir: string, client: string): WorkflowIR {
  const f = join(clientsDir, clientSlug(client), 'workflow.yaml')
  if (!existsSync(f)) throw new Error(`There is no workflow.yaml for ${client} yet. Generate it from the interview first.`)
  return parseWorkflowYaml(readFileSync(f, 'utf8'))
}

/**
 * Checks a client's workflow.yaml with the same compiler the platform uses. With the spec, a box that still needs
 * code is checked against its generated contract, so a mapping its code could never accept is found at Generate
 * time, not after Build it. `skip` names components whose contract.ts was edited by hand (the spec no longer says it).
 */
export function checkWorkflow(ir: WorkflowIR, registry: ComponentRegistry, spec?: ProcessSpec, skip?: Set<string>): CheckResult {
  const a = analyzeWorkflow(ir, registry)
  let errors = a.errors
  if (spec && a.missing.length) {
    const stubs = contractStubs(spec, ir, registry, skip)
    if (stubs.length) errors = analyzeWorkflow(ir, withStubs(registry, stubs)).errors
  }
  return {
    ok: errors.length === 0,
    errors: plainIssues(errors, ir),
    warnings: plainIssues(a.warnings.filter((w) => !/does not exist yet/.test(w)), ir),
    needsCode: a.missing.map((m) => ({ nodeId: m.nodeId, use: m.use, label: ir.nodes[m.nodeId]?.label })),
  }
}

/** The folder's spec.json, and the components whose contract.ts no longer matches what was generated. */
function readSpecForCheck(dir: string): { spec?: ProcessSpec; edited: Set<string> } {
  const edited = new Set<string>()
  const specFile = join(dir, 'spec.json')
  if (!existsSync(specFile)) return { edited }
  let spec: ProcessSpec
  try {
    spec = JSON.parse(readFileSync(specFile, 'utf8'))
    if (!Array.isArray(spec?.steps) || !Array.isArray(spec?.shapes)) return { edited }
  } catch {
    return { edited }
  }
  const manifestFile = join(dir, '.jiffy', 'manifest.json')
  const manifest: Record<string, string> = existsSync(manifestFile) ? JSON.parse(readFileSync(manifestFile, 'utf8')) : {}
  const base = join(dir, 'components')
  if (existsSync(base)) {
    for (const folder of readdirSync(base)) {
      if (!statSync(join(base, folder)).isDirectory()) continue
      for (const name of readdirSync(join(base, folder))) {
        const rel = `components/${folder}/${name}/contract.ts`
        const file = join(dir, rel)
        if (existsSync(file) && manifest[rel] && !matchesManifest(readFileSync(file, 'utf8'), manifest[rel])) edited.add(`${folder}/${name}`)
      }
    }
  }
  return { spec, edited }
}

export function checkClient(clientsDir: string, client: string, registry: ComponentRegistry): CheckResult {
  try {
    const { spec, edited } = readSpecForCheck(join(clientsDir, clientSlug(client)))
    return checkWorkflow(readClientIr(clientsDir, client), registry, spec, edited)
  } catch (e) {
    return { ok: false, errors: [{ text: (e as Error).message }], warnings: [], needsCode: [] }
  }
}

// ---- Components the owner accepted --------------------------------------------------------------------------

/**
 * How a component file is loaded. By default it is a plain import (tsx and vitest run TypeScript), which finds zod only
 * inside the repository. The console and a server set isolatedImporter, which loads a component from any folder and runs it
 * in a process of its own; esbuildImporter is for a console started with AP_BOX_ISOLATION=off (see component-loader.ts).
 */
export type ComponentImporter = (file: string) => Promise<{ default?: unknown } & Record<string, unknown>>
const plainImport: ComponentImporter = (file) => import(/* @vite-ignore */ pathToFileURL(file).href + `?v=${Date.now()}`)
let importer: ComponentImporter = plainImport
export function setComponentImporter(fn: ComponentImporter | undefined) {
  importer = fn ?? plainImport
}
export const importComponent: ComponentImporter = (file) => importer(file)

/** The definition a component file exports, checked against the name it is used by. */
export function componentIn(mod: { default?: unknown }, name: string): ComponentDef {
  const def = mod.default as ComponentDef | undefined
  if (!def?.name || !def.run || !def.config || !def.input || !def.output) throw new Error('the file does not default-export defineComponent({...})')
  if (def.name !== name) throw new Error(`the component is named "${def.name}" but its folder says "${name}"`)
  return def
}

export interface LoadReport {
  loaded: string[]
  failed: { file: string; error: string }[]
}

/**
 * Loads `<dir>/*\/components/<folder>/<name>/component.ts`. Give the registry of the workspace the folder belongs to
 * (`registry.scoped`), and `folderOf` to keep the boxes of each client folder apart as well (`registry.folder`).
 */
export async function loadClientComponents(clientsDir: string, registry: ComponentRegistry, only?: string, folderOf?: (client: string) => ComponentRegistry): Promise<LoadReport> {
  const report: LoadReport = { loaded: [], failed: [] }
  registry.forgetRefused(only)
  if (!existsSync(clientsDir)) return report
  for (const c of readdirSync(clientsDir)) {
    if (only && c !== only) continue
    // a folder without boxes counts as loaded too
    const into = folderOf?.(c) ?? registry
    into.forgetRefused(c)
    const base = join(clientsDir, c, 'components')
    if (!existsSync(base)) continue
    for (const folder of readdirSync(base)) {
      const fdir = join(base, folder)
      if (!statSync(fdir).isDirectory()) continue
      for (const name of readdirSync(fdir)) {
        const file = join(fdir, name, 'component.ts')
        if (!existsSync(file)) continue
        try {
          const def = componentIn(await importComponent(file), `${folder}/${name}`)
          into.put(def)
          report.loaded.push(def.name)
        } catch (e) {
          const error = (e as Error).message
          into.refuse(`${folder}/${name}`, `the client's own box "${folder}/${name}" could not be used: ${error}`, c)
          report.failed.push({ file: relative(clientsDir, file).replace(/\\/g, '/'), error })
        }
      }
    }
  }
  return report
}

export function generatedSummary(g: Generated) {
  return { files: g.files.map((f) => f.path), boxes: g.boxes }
}
