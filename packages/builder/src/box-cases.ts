import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseYaml, stringify } from 'yaml'
import { stableHash } from '@ap/core'

/**
 * Real test cases of a box: the input, settings and output of one visit in a real run, saved by the owner from the
 * Run screen. They live in `components/<folder>/<name>/tests/recorded.yaml`, next to the generated `cases.yaml`.
 * Generate never writes this file and a Build may not change it, so code built again must still give these answers.
 */
export const RECORDED_CASES = 'tests/recorded.yaml'

/** A model or tool answer from the run, given back in the same order when the case runs. */
export interface RecordedCall {
  kind: 'model' | 'tool'
  name: string
  output: unknown
}

export interface RecordedCase {
  name: string
  /** Where it came from. */
  from: { run: string; visit: number; at?: string }
  /** The box's settings in that run (harness settings left out). */
  config?: Record<string, unknown>
  input: unknown
  /** The output the box gave. Compared field by field: extra fields in the new output are fine. */
  expect: unknown
  /** Dotted paths in `expect` that change from run to run (a date, an id) and are not compared. */
  ignore?: string[]
  /** Model and tool answers the box got in that run. */
  calls?: RecordedCall[]
  /** Outside calls a case cannot give back (databases, web requests): the case is reported "not run". */
  needs?: string[]
}

const header = '# Real cases of this box, saved from runs in the console. Code Hands AI never rewrites this file; edit `name` or `ignore` freely.\n'

export function readRecordedCases(componentDir: string): RecordedCase[] {
  const f = join(componentDir, RECORDED_CASES)
  if (!existsSync(f)) return []
  try {
    const doc = parseYaml(readFileSync(f, 'utf8')) as { cases?: RecordedCase[] } | null
    return Array.isArray(doc?.cases) ? doc!.cases : []
  } catch {
    return []
  }
}

const sameCase = (a: { input: unknown; config?: unknown }, b: { input: unknown; config?: unknown }) => stableHash({ i: a.input, c: a.config ?? {} }) === stableHash({ i: b.input, c: b.config ?? {} })

/**
 * Adds a case to the box's recorded.yaml. A case with the same input and settings is not added twice: `existing`
 * names the one already there. The name is made unique.
 */
export function addRecordedCase(componentDir: string, box: string, c: RecordedCase): { added: boolean; name: string; existing?: string } {
  const cases = readRecordedCases(componentDir)
  const twin = cases.find((x) => sameCase(x, c))
  if (twin) return { added: false, name: twin.name, existing: twin.name }
  let name = c.name.trim() || 'case'
  for (let n = 2; cases.some((x) => x.name === name); n++) name = `${c.name.trim()} (${n})`
  cases.push({ ...c, name })
  const f = join(componentDir, RECORDED_CASES)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, header + stringify({ box, cases }, { lineWidth: 0 }))
  return { added: true, name }
}

/** `value` without the dotted paths in `paths` (`total`, `lines.0.price`). */
export function withoutPaths(value: unknown, paths: string[] = []): unknown {
  if (!paths.length) return value
  const copy = JSON.parse(JSON.stringify(value ?? null))
  for (const p of paths) {
    const keys = p.split('.')
    let at: any = copy
    for (const k of keys.slice(0, -1)) at = at && typeof at === 'object' ? at[k] : undefined
    if (at && typeof at === 'object') delete at[keys.at(-1)!]
  }
  return copy
}

/** What the case context throws when it cannot give something back. Any other error is the box's own. */
export class CaseNeeds extends Error {}

/**
 * The context a case runs with. Plain values (run id, try number) are there; model and tool calls answer from the
 * recorded calls, in order; anything else (databases, web requests, files, a person) cannot be given back, so it
 * throws `CaseNeeds` and the case is reported "not run".
 */
export function caseContext(c: { calls?: RecordedCall[] } = {}, signal: AbortSignal = new AbortController().signal) {
  const left = [...(c.calls ?? [])]
  const next = (kind: RecordedCall['kind'], name?: string) => {
    const i = left.findIndex((x) => x.kind === kind && (name === undefined || x.name === name))
    if (i < 0) throw new CaseNeeds(`needs a ${kind} answer${name ? ` from ${name}` : ''} that this case did not record`)
    return left.splice(i, 1)[0].output
  }
  const plain: Record<string, unknown> = {
    runId: 'case', tenantId: 'case', nodeId: 'case', attempt: 1, feedback: [], idempotencyKey: 'case', dryRun: true,
    // fires only for a box run apart, whose case has a time limit (see build.ts)
    signal,
    model: { generate: async () => next('model') },
    tools: { call: async (name: string) => next('tool', name) },
    // the model answers from the record, so the prompt text does not matter here
    prompt: async (key: string) => ({ key, text: '', template: '', versions: [], memoryIds: [] }),
  }
  return new Proxy(plain, {
    get: (t, k) => {
      if (k in t) return t[k as string]
      if (k === 'then') return undefined
      throw new CaseNeeds(`needs ctx.${String(k)}, which a test case cannot give back`)
    },
  })
}
