import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parse as parseYaml, stringify } from 'yaml'
import { readFileText } from './file-text.ts'
import type { Field, ProcessSpec } from './spec.ts'

/**
 * Sample cases of a client folder: the inputs a test run can start from. A case lives in `tests/cases.yaml` with either an
 * `input` (the trigger's input itself) or a `start` that names a fixture file (`start: { email: fixtures/x.json }`).
 * Fixture paths are relative to the client folder, so a folder carries everything its samples need.
 */
export interface GeneratedLike {
  path: string
  content: string
}

export interface SampleCase {
  /** Position of the case in tests/cases.yaml. */
  index: number
  name: string
  description?: string
  /** The trigger input. A `{ $file }` value inside it is stored by the caller before the run. */
  input: Record<string, unknown>
  /** What the case says should happen, as written in the file (a plain sentence or a small object). */
  expect?: unknown
  /** True for the sample the generator made up from the trigger's fields because there was no real example. */
  madeUp: boolean
  /** Fixture the input was read from, when the case used `start`. */
  fixture?: string
}

const PLACEHOLDER = /<\w+>/

export function readCases(dir: string): any[] {
  const f = join(dir, 'tests', 'cases.yaml')
  if (!existsSync(f)) return []
  try {
    const c = (parseYaml(readFileSync(f, 'utf8')) as any)?.cases
    return Array.isArray(c) ? c : []
  } catch {
    return []
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** The fixture a `start` points at: the first string value that names a .json file that exists inside the folder. */
function startFixture(dir: string, start: unknown): { rel: string; value: Record<string, unknown> } | undefined {
  if (!isObject(start)) return undefined
  for (const v of Object.values(start)) {
    if (typeof v !== 'string' || !/\.json$/i.test(v) || v.startsWith('/') || v.split(/[\\/]/).includes('..')) continue
    const f = join(dir, v)
    if (!existsSync(f)) continue
    try {
      const parsed = JSON.parse(readFileSync(f, 'utf8'))
      if (isObject(parsed)) return { rel: v, value: parsed }
    } catch {
      /* a broken fixture is not a sample */
    }
  }
  return undefined
}

/** The cases a run can start from: a complete input, or a fixture that exists. Cases with placeholders or nothing to send are left out. */
export function sampleCases(dir: string): SampleCase[] {
  const out: SampleCase[] = []
  readCases(dir).forEach((c, index) => {
    if (!isObject(c) || typeof c.name !== 'string') return
    const base = { index, name: c.name, description: typeof c.description === 'string' ? c.description : undefined, expect: c.expect, madeUp: c.madeUp === true }
    if (isObject(c.input) && (Object.keys(c.input).length > 0 || c.madeUp === true) && !PLACEHOLDER.test(JSON.stringify(c.input))) {
      out.push({ ...base, input: c.input })
      return
    }
    const fx = startFixture(dir, c.start)
    if (fx) out.push({ ...base, input: fx.value, fixture: fx.rel })
  })
  return out
}

/** Does this folder have at least one case a run can start from? */
export const hasUsableCases = (dir: string) => sampleCases(dir).length > 0

// ---- Blueprint samples -----------------------------------------------------------------------------------------

function walk(dir: string, base = dir, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (statSync(p).isDirectory()) walk(p, base, out)
    else out.push(relative(base, p).replace(/\\/g, '/'))
  }
  return out
}

export interface BlueprintSamples {
  /** The blueprint's own tests/cases.yaml text, or undefined when it has none. */
  casesYaml?: string
  /** `fixtures/...` files, as text (see file-text.ts for sheets and PDFs). */
  fixtures: GeneratedLike[]
}

/** Reads a blueprint's test cases and fixture files so they can be copied into a client folder. Paths stay relative to the folder. */
export function readBlueprintSamples(blueprintDir: string): BlueprintSamples {
  const cf = join(blueprintDir, 'tests', 'cases.yaml')
  const fdir = join(blueprintDir, 'fixtures')
  return {
    casesYaml: existsSync(cf) ? readFileSync(cf, 'utf8').replace(/\r\n/g, '\n') : undefined,
    fixtures: existsSync(fdir) ? walk(fdir, blueprintDir).sort().map((p) => ({ path: p, content: readFileText(join(blueprintDir, p)).replace(/\r\n/g, '\n') })) : [],
  }
}

const casesOfYaml = (text: string | undefined): any[] => {
  try {
    const c = (parseYaml(text ?? '') as any)?.cases
    return Array.isArray(c) ? c : []
  } catch {
    return []
  }
}

/**
 * Adds or updates one case in `tests/cases.yaml` text, keeping all other cases intact.
 * Returns the updated YAML text and whether an existing case was replaced.
 */
export function upsertCaseYaml(
  existingText: string | undefined,
  entry: { name: string; input: Record<string, unknown>; expect?: unknown; description?: string },
): { content: string; replaced: boolean } {
  const cases = [...casesOfYaml(existingText)]
  const idx = cases.findIndex((c) => isObject(c) && c.name === entry.name)
  const record: Record<string, unknown> = {
    name: entry.name,
    ...(entry.description ? { description: entry.description } : {}),
    input: entry.input,
    ...(entry.expect !== undefined && entry.expect !== '' ? { expect: entry.expect } : {}),
  }
  if (idx >= 0) cases[idx] = record
  else cases.push(record)
  return { content: stringify({ cases }, { lineWidth: 0 }), replaced: idx >= 0 }
}

/**
 * Adds cases to an existing tests/cases.yaml text without touching what is there: a case whose name is already present is not
 * added again, and the owner's own cases stay first and unchanged. Returns the new text and the names that were added.
 */
export function mergeCases(existing: string | undefined, add: any[]): { content: string; added: string[] } {
  const have = casesOfYaml(existing)
  const names = new Set(have.map((c) => String(c?.name)))
  const fresh = add.filter((c) => !names.has(String(c?.name)))
  if (!fresh.length) return { content: existing ?? stringify({ cases: [] }), added: [] }
  const head = existing ? (parseYaml(existing) as Record<string, unknown>) : {}
  return { content: stringify({ ...(isObject(head) ? head : {}), cases: [...have, ...fresh] }, { lineWidth: 0 }), added: fresh.map((c) => String(c.name)) }
}

/**
 * Files that bring a blueprint's samples into a client folder. When the folder already has a cases file whose cases are only
 * a placeholder (`cases: []`), the blueprint's text is used as it is; otherwise its cases are appended by name.
 */
export function blueprintSampleFiles(s: BlueprintSamples, existingCases?: string, extraCases: any[] = []): GeneratedLike[] {
  const files: GeneratedLike[] = [...s.fixtures]
  if (s.casesYaml) {
    const bp = casesOfYaml(s.casesYaml)
    const base = casesOfYaml(existingCases).length ? existingCases : undefined
    if (!base && !extraCases.length) files.push({ path: 'tests/cases.yaml', content: s.casesYaml.endsWith('\n') ? s.casesYaml : s.casesYaml + '\n' })
    else files.push({ path: 'tests/cases.yaml', content: mergeCases(mergeCases(base, bp).content, extraCases).content })
  }
  return files
}

// ---- A made up sample ----------------------------------------------------------------------------------------------

const fieldValue = (f: Field): unknown => {
  if (f.example !== undefined) return f.example
  switch (f.type) {
    case 'string': return `sample ${f.name}`
    case 'number': return 1
    case 'boolean': return true
    case 'date': return '2026-01-15'
    case 'list': return f.fields?.length ? [Object.fromEntries(f.fields.map((x) => [x.name, fieldValue(x)]))] : []
    case 'object': return f.fields?.length ? Object.fromEntries(f.fields.map((x) => [x.name, fieldValue(x)])) : {}
    default: return `sample ${f.name}`
  }
}

/** Names the boxes read from the trigger: `$.trigger.a.b` in any input mapping. Used when the trigger's fields were never written down. */
function triggerPaths(spec: ProcessSpec): string[] {
  const found = new Set<string>()
  const visit = (v: unknown) => {
    if (typeof v === 'string') {
      const m = /^\$\.trigger\.([A-Za-z0-9_.]+)$/.exec(v)
      if (m) found.add(m[1])
    } else if (Array.isArray(v)) v.forEach(visit)
    else if (isObject(v)) Object.values(v).forEach(visit)
  }
  for (const s of spec.steps) visit(s.inputs)
  return [...found]
}

/** A sample input built from the trigger's fields (or, failing that, from what the boxes read from the trigger). Always labelled as made up. */
export function madeUpInput(spec: ProcessSpec): Record<string, unknown> {
  // an email trigger takes a message, whatever the process then reads from it
  if (spec.trigger?.kind === 'email' || spec.trigger?.use === 'triggers/email') {
    return { messageId: '<made-up-1@example.test>', from: 'Sample Sender <sender@example.test>', subject: 'Made up sample message', body: 'This message was made up for a test run. It is not a real email.' }
  }
  const fields = spec.trigger?.outputFields
  if (fields?.length) return Object.fromEntries(fields.map((f) => [f.name, fieldValue(f)]))
  const out: Record<string, unknown> = {}
  for (const p of triggerPaths(spec)) {
    const parts = p.split('.')
    let at = out
    parts.forEach((k, i) => {
      if (i === parts.length - 1) at[k] = `sample ${k}`
      else at = (at[k] = isObject(at[k]) ? at[k] : {}) as Record<string, unknown>
    })
  }
  return out
}

export const MADE_UP_NAME = 'Made up sample (not a real example)'

export function madeUpCase(spec: ProcessSpec) {
  return {
    name: MADE_UP_NAME,
    description: 'Code Hands AI made this input up from the fields the process receives, because no real example was given. Replace it with a real one when you have it.',
    madeUp: true,
    input: madeUpInput(spec),
    expect: 'The run finishes, or waits for a person. The input is made up, so read the result yourself.',
  }
}
