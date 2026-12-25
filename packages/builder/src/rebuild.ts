import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { asGenerated } from './case-file.ts'
import { readFileText } from './file-text.ts'
import type { CatalogEntry } from './catalog.ts'
import { generateClientFiles, type Generated, type GeneratedFile } from './generate.ts'
import type { BlueprintSamples } from './samples.ts'
import { ProcessSpecSchema, type ProcessSpec } from './spec.ts'

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const NL = '\n'

/** What a Generate used besides spec.json. With these and spec.json, the same files come out again. */
export interface GenerationInputs {
  /** Open points written into README.md (notes, skipped questions, topics not discussed). */
  notes: string[]
  /** The blueprint the interview started from, by name. */
  blueprint?: string
}

/** A blueprint's files that Generate copies into the folder. */
export interface BlueprintSource {
  name: string
  title: string
  samples: BlueprintSamples
  /** Prompt key -> first version of the text. */
  prompts: Record<string, string>
}

/** Kept in `.jiffy/rebuild.json`: the inputs of the last Generate and the hash of every file it produced. */
export interface RebuildRecord {
  version: 1
  inputs: GenerationInputs
  files: Record<string, string>
  /** Portable planning state. Never serialize an InterviewState into the repository. */
  handoff?: { topics: Record<string, string>; locked: string[] }
}

export const REBUILD_FILE = '.jiffy/rebuild.json'

/**
 * Every file Generate writes into a client folder, and the record that lets the rebuild check make them again.
 * `catalog` must be the platform's own components only (library and blueprints), never ones built in client folders:
 * otherwise accepting a Build would change what the same spec generates.
 */
export function generateFolder(spec: ProcessSpec, catalog: CatalogEntry[], inputs: GenerationInputs, bp?: BlueprintSource): Generated & { record: RebuildRecord } {
  const g = generateClientFiles(spec, catalog, inputs.notes, { blueprintSamples: bp?.samples })
  const extra: GeneratedFile[] = bp
    ? [
        ...Object.entries(bp.prompts)
          // a step with its own copy of a blueprint's prompt (`<folder>.<prompt>`) does not need the first one too
          .filter(([k]) => !g.files.some((f) => f.path === `prompts/${k}.md` || (f.path.startsWith('prompts/') && f.path.endsWith(`.${k}.md`))))
          .map(([k, text]) => ({ path: `prompts/${k}.md`, content: text.trim() + NL })),
        { path: 'blueprint.json', content: JSON.stringify({ name: bp.name, title: bp.title }, null, 2) + NL },
      ]
    : []
  const files = [...g.files, ...extra]
  const record: RebuildRecord = { version: 1, inputs: { notes: inputs.notes, ...(bp ? { blueprint: bp.name } : {}) }, files: Object.fromEntries(files.map((f) => [f.path, sha(f.content)])) }
  return { ...g, files, record }
}

export function writeRebuildRecord(dir: string, record: RebuildRecord) {
  const f = join(dir, REBUILD_FILE)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(record, null, 2) + NL)
}

export interface RebuildReport {
  /** True when spec.json and the recorded inputs make exactly the files of the last Generate. */
  ok: boolean
  /** Set when the check could not run, in plain words. */
  reason?: string
  /** How many files were made again and compared. */
  checked: number
  /** spec.json on disk is not the one the last Generate wrote. */
  specEdited: boolean
  /** Files whose rebuild differs from the last Generate: changed, new (made now, not then) or gone (made then, not now). */
  differs: { path: string; was: 'changed' | 'new' | 'gone' }[]
  /** Files on disk the owner changed after Generate. Not a failure: Generate keeps them. */
  editedByHand: string[]
}

/** The same text, whether git or an editor turned its line ends into CRLF. */
const sameAs = (disk: string, hash: string) => sha(disk) === hash || sha(disk.replace(/\r\n/g, NL)) === hash

/**
 * Makes the folder's files again from spec.json and the recorded inputs, and compares them with what the last Generate made.
 * A difference means the generator, the component library or spec.json changed since then: Generate would now write
 * other files from the same interview.
 */
export function rebuildCheck(dir: string, catalog: CatalogEntry[], findBlueprint: (name: string) => BlueprintSource | undefined): RebuildReport {
  const report: RebuildReport = { ok: false, checked: 0, specEdited: false, differs: [], editedByHand: [] }
  const fail = (reason: string) => ({ ...report, reason })
  const specFile = join(dir, 'spec.json')
  const recFile = join(dir, REBUILD_FILE)
  if (!existsSync(specFile)) return fail('There is no spec.json in this folder, so there is nothing to rebuild from.')
  if (!existsSync(recFile)) return fail('This folder was generated before Code Hands AI kept a rebuild record. Press Generate once, then the check can run.')
  let rec: RebuildRecord
  let specText: string
  let spec: unknown
  try {
    rec = JSON.parse(readFileSync(recFile, 'utf8'))
    if (rec?.version !== 1 || typeof rec.files !== 'object') return fail('The rebuild record is in a form this version does not read. Press Generate once to write it again.')
    specText = readFileSync(specFile, 'utf8')
    spec = JSON.parse(specText)
  } catch (e) {
    return fail(`spec.json or the rebuild record is not valid JSON: ${(e as Error).message}`)
  }
  const bpName = rec.inputs?.blueprint
  const bp = bpName ? findBlueprint(bpName) : undefined
  if (bpName && !bp) return fail(`The folder was generated from the blueprint "${bpName}", which is not installed any more.`)
  const valid = ProcessSpecSchema.safeParse(spec)
  if (!valid.success) return fail(`spec.json no longer reads as a process spec: ${valid.error.issues[0]?.path.join('.')} ${valid.error.issues[0]?.message}`)
  let files: GeneratedFile[]
  try {
    // the spec exactly as stored: Generate got it unparsed too, and parsing could fill in or drop fields
    files = generateFolder(spec as ProcessSpec, catalog, { notes: rec.inputs?.notes ?? [], blueprint: bpName }, bp).files
  } catch (e) {
    return fail(`The generator stopped on this spec.json: ${(e as Error).message.split('\n')[0]}`)
  }
  const recorded = rec.files['spec.json']
  report.specEdited = !!recorded && !sameAs(specText, recorded)
  const now = new Map(files.map((f) => [f.path, sha(f.content)]))
  for (const [path, hash] of now) {
    if (!(path in rec.files)) report.differs.push({ path, was: 'new' })
    else if (rec.files[path] !== hash) report.differs.push({ path, was: 'changed' })
  }
  for (const path of Object.keys(rec.files)) if (!now.has(path)) report.differs.push({ path, was: 'gone' })
  for (const [path, hash] of Object.entries(rec.files)) {
    const f = join(dir, path)
    if (path !== 'spec.json' && existsSync(f) && !sameAs(asGenerated(path, readFileText(f)), hash)) report.editedByHand.push(path)
  }
  report.checked = now.size
  report.differs.sort((a, b) => a.path.localeCompare(b.path))
  report.ok = !report.specEdited && report.differs.length === 0
  return report
}
