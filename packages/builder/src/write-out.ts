import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, isAbsolute, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { stringify } from 'yaml'
import { parseWorkflowYaml, type BundleCode, type WorkflowIR } from '@ap/core'
import type { GeneratedFile } from './generate.ts'
import { blueprintSampleFiles, type BlueprintSamples } from './samples.ts'

/**
 * "Get the code": the files of a workflow that so far lives only in the platform (it came from a blueprint, or was made
 * on the screen). Afterwards the folder is the same as one Ask AI made, except that there is no spec.json.
 */

/** A step whose code comes with the platform and is copied into the folder, so the owner can change it. */
export interface CopiedStep {
  use: string
  /** Its name in the folder. It has to differ: a folder may not replace a step the platform has under the same name. */
  as: string
  what: string
  source: string
  /** The text of the shapes file it imports as `./schemas.ts`. The steps of one blueprint share it. */
  shapes?: string
  /** Keep the shapes file beside the code, for one step copied into a folder that has shared shapes of its own. */
  beside?: boolean
}

export interface WriteOutInput {
  /** The workflow as it runs now. */
  ir: WorkflowIR
  /** Settings changed on the screen since, by step id. They become part of workflow.yaml. */
  nodeConfig?: Record<string, Record<string, unknown>>
  prompts: Record<string, string>
  copied: CopiedStep[]
  /** The code the deployment carries itself. */
  code?: BundleCode | null
  blueprint?: { name: string; title: string }
  samples?: BlueprintSamples
  connections: { name: string; kind: string; purpose?: string; readOnly: boolean }[]
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

/**
 * Whether a path may be written into a client folder. Stored code can come from an imported package, so its paths are
 * not trusted: plain names only, no `..`, no hidden file, no drive, nothing Windows reads as something else.
 */
export function plainPath(path: string): boolean {
  return path.length <= 200 && path.split('/').every((p) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(p) && !p.endsWith('.') && !RESERVED.test(p))
}

const SHAPES = 'schemas/index.ts'
const quoted = (s: string) => `'${s}'`

/** Files of the component library that a step may import, and that `@ap/components` gives under the same names. */
const LIBRARY = /(from\s+)'\.\.\/(?:define|schemas|decisions\/checks|decisions\/rules)\.ts'/g

/** The code of a copied step under its new name, importing only what a client folder may. */
export function renameStep(s: CopiedStep): string {
  const text = s.source.replace(/\r\n/g, '\n')
  const names = text.split(`name: ${quoted(s.use)}`).length - 1
  if (names !== 1) throw new Error(`The code of the step ${s.use} does not say its name in one place, so it cannot be copied.`)
  const out = text.replace(`name: ${quoted(s.use)}`, `name: ${quoted(s.as)}`).replace(LIBRARY, `$1'@ap/components'`).replace(/(from\s+)'\.\/schemas\.ts'/g, s.beside ? `$1'./schemas.ts'` : `$1'../../../${SHAPES}'`)
  const shapes = s.beside ? './schemas.ts' : `../../../${SHAPES}`
  const other = /(?:from|import)\s*\(?\s*['"](\.[^'"]*)['"]/g
  for (const m of out.matchAll(other)) if (s.shapes === undefined || m[1] !== shapes) throw new Error(`The step ${s.use} is made of several files of the platform (${m[1]}), so it cannot be copied.`)
  return out
}

/** The files of one copied step, by their path in the folder. */
export const stepFiles = (s: CopiedStep): GeneratedFile[] => [
  { path: `components/${s.as}/component.ts`, content: renameStep(s) },
  { path: `components/${s.as}/README.md`, content: `# ${s.as}\n\n${s.what}\n\nA copy of \`${s.use}\`, which comes with the platform.\n` },
  ...(s.shapes !== undefined ? [{ path: s.beside ? `components/${s.as}/schemas.ts` : SHAPES, content: s.shapes.replace(/\r\n/g, '\n') }] : []),
]

/** workflow.yaml of a checked workflow. Reading it back gives the same workflow, or this throws. */
export function renderWorkflow(ir: WorkflowIR): string {
  const text = stringify(
    {
      workflow: ir.workflow,
      ...(ir.version !== undefined ? { version: ir.version } : {}),
      ...(ir.description ? { description: ir.description } : {}),
      nodes: Object.fromEntries(Object.entries(ir.nodes).map(([id, n]) => [id, {
        use: n.use,
        ...(n.label ? { label: n.label } : {}),
        ...(Object.keys(n.config).length ? { config: n.config } : {}),
        ...(n.over !== undefined ? { over: n.over } : {}),
        ...(Object.keys(n.in).length ? { in: n.in } : {}),
        ...(n.max_visits !== undefined ? { max_visits: n.max_visits } : {}),
      }])),
      edges: ir.edges.map((e) => `${e.from}${e.port === 'default' ? '' : `.${e.port}`} -> ${e.to}`),
    },
    { lineWidth: 0, aliasDuplicateObjects: false },
  )
  const plain = (x: WorkflowIR) => JSON.parse(JSON.stringify({ ...x, description: x.description || undefined, nodes: Object.fromEntries(Object.entries(x.nodes).map(([id, n]) => [id, { ...n, label: n.label || undefined }])) }))
  if (!isDeepStrictEqual(plain(parseWorkflowYaml(text)), plain(ir))) throw new Error('The workflow could not be written as a file without a change.')
  return text
}

const readme = (o: WriteOutInput, ir: WorkflowIR) => {
  const own = new Map(o.copied.map((s) => [s.as, s]))
  const has = (use: string) => own.has(use) || !!o.code?.components[use]
  return [
    `# ${o.blueprint?.title ?? ir.workflow}`, '',
    ...(ir.description ? [ir.description, ''] : []),
    '## Steps',
    ...Object.entries(ir.nodes).map(([id, n]) => `- ${n.label ?? id}: ${has(n.use) ? `\`components/${n.use}/component.ts\`` : `built in, \`${n.use}\``}`),
    '',
    ...(o.connections.length ? ['## Connections', ...o.connections.map((c) => `- \`${c.name}\` (${c.kind}${c.readOnly ? ', read only' : ', can write'})${c.purpose ? `: ${c.purpose}` : ''}`), ''] : []),
  ].join('\n')
}

/** Every file of the folder. Nothing is written here. */
export function writeOut(o: WriteOutInput): { files: GeneratedFile[]; ir: WorkflowIR } {
  const to = new Map(o.copied.map((s) => [s.use, s.as]))
  const ir: WorkflowIR = {
    ...o.ir,
    nodes: Object.fromEntries(Object.entries(o.ir.nodes).map(([id, n]) => [id, { ...n, use: to.get(n.use) ?? n.use, config: { ...n.config, ...(o.nodeConfig?.[id] ?? {}) } }])),
  }
  const files: GeneratedFile[] = [{ path: 'workflow.yaml', content: renderWorkflow(ir) }]
  for (const [key, text] of Object.entries(o.prompts)) files.push({ path: `prompts/${key}.md`, content: text.replace(/\r\n/g, '\n').trimEnd() + '\n' })
  for (const s of o.copied) files.push(...stepFiles(s))
  // a deployment names its files "<folder>/components/..."; the folder in front is the one it was deployed from
  for (const [path, content] of Object.entries(o.code?.files ?? {})) files.push({ path: path.split('/').slice(1).join('/'), content })
  if (o.blueprint) files.push({ path: 'blueprint.json', content: JSON.stringify({ name: o.blueprint.name, title: o.blueprint.title }, null, 2) + '\n' })
  if (o.samples) files.push(...blueprintSampleFiles(o.samples))
  if (!files.some((f) => f.path === 'tests/cases.yaml')) files.push({ path: 'tests/cases.yaml', content: stringify({ workflow: ir.workflow, cases: [] }) })
  files.push({
    path: 'connections.yaml',
    content: stringify({ note: 'Names and kinds only. Secrets are never written here; set them in the console, which keeps them outside git.', connections: o.connections }, { lineWidth: 0 }),
  })
  files.push({ path: 'README.md', content: readme(o, ir) })

  const seen = new Map<string, GeneratedFile>()
  for (const f of files) {
    if (!plainPath(f.path)) throw new Error(`The file name "${f.path}" cannot be used in a folder.`)
    // Windows keeps one file for two spellings
    const before = seen.get(f.path.toLowerCase())
    if (before && (before.path !== f.path || before.content !== f.content)) throw new Error(`Two different files would be called ${f.path}.`)
    seen.set(f.path.toLowerCase(), f)
  }
  return { files: [...seen.values()], ir }
}

/**
 * Makes the folder `dir` and writes the files into it. It never touches a folder that is there already. workflow.yaml
 * comes last, because a folder without it is not a workflow yet. When something fails, the new folder goes away again.
 */
export function makeFolder(dir: string, files: GeneratedFile[]) {
  const root = resolve(dir)
  mkdirSync(dirname(root), { recursive: true })
  mkdirSync(root) // throws when it exists
  try {
    for (const f of [...files].sort((a, b) => Number(a.path === 'workflow.yaml') - Number(b.path === 'workflow.yaml'))) {
      const full = join(root, ...f.path.split('/'))
      const inside = relative(root, full)
      if (!plainPath(f.path) || !inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error(`The file name "${f.path}" cannot be used in a folder.`)
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, f.content, { flag: 'wx' })
    }
  } catch (e) {
    rmSync(root, { recursive: true, force: true })
    throw e
  }
}
