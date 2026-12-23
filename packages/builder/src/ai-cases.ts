import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Document, isMap, isSeq, parse as parseYaml, parseDocument, type YAMLSeq } from 'yaml'
import { tryParseJson, type AiProvider, type ProviderError, type Usage } from '@ap/ai-providers'
import { importComponent } from './client.ts'
import { readFrozen } from './freeze.ts'

/**
 * Extra test cases for a box, asked of the provider before it writes the box's code. They go into the box's
 * tests/cases.yaml, marked `writtenBy: AI`; the cases already there are never changed. The code must pass them.
 */

/** One case of a box. `refused`: bad input, so the contract must reject it or `run` must throw. */
export type BoxCase = { name?: string; input?: unknown; expect?: unknown; refused?: unknown; writtenBy?: unknown; kind?: unknown }

export const CASE_KINDS = ['normal', 'edge', 'bad input'] as const
export const MAX_AI_CASES = 8

/** What asking for the extra cases of one box came to. Kept on the build record. */
export interface ExtraCases {
  /** The box's label. */
  box: string
  added: number
  /** In plain words: what stays untested or was left out, and why. */
  problems: string[]
  /** False when the provider was not called for this box. */
  asked: boolean
  usage?: Usage
}

export const casesPath = (dir: string, use: string) => join(dir, 'components', use, 'tests', 'cases.yaml')
export const textOf = (file: string) => (existsSync(file) ? readFileSync(file, 'utf8') : undefined)

/** The cases of a cases.yaml text, or none when there is no text or it cannot be read. */
export function casesOfText(text: string | undefined): BoxCase[] {
  try {
    const cases = (parseYaml(text ?? '') as { cases?: unknown } | null)?.cases
    return Array.isArray(cases) ? (cases as BoxCase[]).filter(Boolean) : []
  } catch {
    return []
  }
}

/** Whether cases can be added to this text without losing anything in it. */
function canAddTo(text: string | undefined): boolean {
  if (!text?.trim()) return true
  const doc = parseDocument(text)
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) return false
  const cases = doc.get('cases')
  return cases === undefined || cases === null || isSeq(cases)
}

/** The same text with these cases at the end. What is there, comments included, stays. Call only when `canAddTo`. */
function addTo(text: string | undefined, box: string, cases: BoxCase[]): string {
  const doc: Document = text?.trim() ? parseDocument(text) : new Document({ box, cases: [] })
  if (!isSeq(doc.get('cases'))) doc.set('cases', doc.createNode([]))
  const seq = doc.get('cases') as YAMLSeq
  seq.flow = false
  for (const c of cases) seq.add(doc.createNode(c))
  return doc.toString({ lineWidth: 0 })
}

function withoutAiCases(text: string): string {
  const doc = parseDocument(text)
  const seq = doc.get('cases')
  if (!isSeq(seq)) return text
  seq.items = seq.items.filter((i) => !(isMap(i) && i.get('writtenBy') === 'AI'))
  return doc.toString({ lineWidth: 0 })
}

/**
 * What a box's cases.yaml must hold after the code writer has worked: exactly what it held before, plus the cases the
 * writer added, marked as written by AI. So nothing it changed or removed stays changed or removed.
 */
export function keptCases(before: string | undefined, after: string | undefined, box: string): string | undefined {
  const have = casesOfText(before)
  const extra = casesOfText(after)
    .filter((a) => a.input !== undefined && !have.some((h) => isDeepStrictEqual(h.input, a.input)))
    .map((a) => ({ ...a, writtenBy: 'AI' }))
  return extra.length && canAddTo(before) ? addTo(before, box, extra) : before
}

export const CASES_SYSTEM = `You write test cases for one box of a workflow in Code Hands AI, before its code exists. You get its contract and its rules. Write cases that a correct implementation must pass.
- Write at least one case of each kind: "normal" (a typical input), "edge" (allowed but unusual, such as an empty list, a zero or a limit) and "bad input" (input the box must refuse or handle). At most ${MAX_AI_CASES} cases.
- "input" is a JSON object in the shape the contract's input takes. Only a case with "refused": true may break that shape.
- "expect" holds only the output fields whose exact value follows from the contract and the rules. Fields you leave out are not compared. When no value is certain, make "expect" one sentence that says what should happen.
- A bad input that must be refused has "refused": true and no "expect". It passes when the contract rejects the input or the code throws an Error with a plain message.
- Make up every value. Write no real names, addresses or secrets. Write no em dashes.
Answer with one JSON object only: {"cases":[{"name":"short name","kind":"normal","input":{},"expect":{}}]}`

function casesPrompt(sandbox: string, box: { use: string; label: string; purpose?: string }, have: string | undefined): string {
  const file = (p: string) => textOf(join(sandbox, p))?.slice(0, 12_000)
  const block = (title: string, lang: string, text: string | undefined) => (text ? [`## ${title}`, '```' + lang, text, '```', ''] : [])
  const schemas = existsSync(join(sandbox, 'schemas')) ? readdirSync(join(sandbox, 'schemas')).filter((n) => n.endsWith('.ts') && n !== 'index.ts') : []
  return [
    `# Test cases for the box "${box.label}" (component ${box.use})`,
    box.purpose ?? '',
    '',
    ...block('contract.ts', 'ts', file(`components/${box.use}/contract.ts`)),
    ...schemas.flatMap((n) => block(`schemas/${n}`, 'ts', file(`schemas/${n}`))),
    ...block('The rules of the box (README.md)', 'markdown', file(`components/${box.use}/README.md`)),
    ...block('Cases it already has, do not repeat them', 'yaml', have?.slice(0, 12_000)),
    'Give the extra cases now.',
  ].join('\n')
}

type Schema = { safeParse(v: unknown): { success: boolean }; shape?: Record<string, unknown> }
type Contract = { input?: Schema; output?: Schema }

/** Loaded from a throwaway copy: a module stays in memory under its path, and the code writer may still change these files. */
async function contractOf(sandbox: string, use: string): Promise<Contract> {
  const copy = `${sandbox}-contract`
  try {
    cpSync(sandbox, copy, { recursive: true })
    return (await importComponent(join(copy, 'components', use, 'contract.ts'))) as Contract
  } catch {
    return {}
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Why a case of the provider cannot be used, or the case as it will be written. */
function usable(raw: Record<string, unknown>, have: BoxCase[], contract: Contract): BoxCase | string {
  const kind = String(raw.kind ?? '').toLowerCase().replace(/[_-]+/g, ' ')
  if (!(CASE_KINDS as readonly string[]).includes(kind)) return 'it does not say whether it is a normal, edge or bad input case'
  if (!isObject(raw.input)) return 'it has no input object'
  if (/<\w+>/.test(JSON.stringify(raw.input))) return 'its input is a placeholder'
  if (have.some((h) => isDeepStrictEqual(h.input, raw.input))) return 'a case with this input is already there'
  const base = { writtenBy: 'AI', kind, input: raw.input }
  if (raw.refused === true) return { ...base, refused: true }
  if (contract.input && !contract.input.safeParse(raw.input).success) return 'its input does not fit the contract'
  if (typeof raw.expect === 'string' && raw.expect.trim()) return { ...base, expect: raw.expect.trim() }
  if (!isObject(raw.expect) || !Object.keys(raw.expect).length) return 'it expects nothing that could be checked'
  const fields = Object.keys(contract.output?.shape ?? {})
  const unknown = fields.length ? Object.keys(raw.expect).filter((k) => !fields.includes(k)) : []
  if (unknown.length) return `it expects ${unknown.join(', ')}, which the box does not return`
  return { ...base, expect: raw.expect }
}

function pickCases(answer: string, have: BoxCase[], contract: Contract): { cases: BoxCase[]; problems: string[] } {
  const list = (tryParseJson(answer) as { cases?: unknown } | undefined)?.cases
  const cases: BoxCase[] = []
  const problems: string[] = []
  const names = new Set(have.map((c) => String(c.name)))
  for (const raw of Array.isArray(list) ? list.filter(isObject) : []) {
    const wanted = String(raw.name ?? '').trim().slice(0, 120) || 'case'
    const c = cases.length >= MAX_AI_CASES ? `at most ${MAX_AI_CASES} cases are added` : usable(raw, [...have, ...cases], contract)
    if (typeof c === 'string') {
      problems.push(`The AI's case "${wanted}" was left out: ${c}.`)
      continue
    }
    let name = wanted
    for (let n = 2; names.has(name); n++) name = `${wanted} (${n})`
    names.add(name)
    cases.push({ name, ...c })
  }
  if (!cases.length) problems.push('The AI gave no usable test cases.')
  return { cases, problems: [...problems, ...CASE_KINDS.filter((k) => !cases.some((c) => c.kind === k)).map((k) => `No ${k} case was added.`)] }
}

/**
 * Asks for the extra cases of one box and adds them to the working copy. Never fails the build: whatever goes wrong is
 * said in `problems`. Accepted code is frozen, so its cases are kept as they are; when its contract changed since, the
 * earlier AI cases are replaced.
 */
export async function addExtraCases(o: { provider: AiProvider; sandbox: string; clientDir: string; box: { use: string; label: string; purpose?: string } }): Promise<ExtraCases> {
  const { provider, sandbox, box } = o
  const out: ExtraCases = { box: box.label, added: 0, problems: [], asked: false }
  const skip = (why: string) => ({ ...out, problems: [why] })
  const frozen = readFrozen(o.clientDir)
  const stale = !!frozen.stale[box.use]
  if (frozen.components[box.use] && !stale) return skip('Its accepted code is frozen, so its test cases are kept as they are and no more were asked for.')
  const file = casesPath(sandbox, box.use)
  const text = textOf(file)
  if (!canAddTo(text)) return skip('Its tests/cases.yaml could not be read, so it was left alone and no more cases were asked for.')
  const base = stale && text ? withoutAiCases(text) : text
  out.asked = true
  let answer: string
  try {
    const res = await provider.chat({ system: CASES_SYSTEM, prompt: casesPrompt(sandbox, box, base), purpose: 'test-cases' })
    answer = res.text
    out.usage = res.usage
  } catch (e) {
    return { ...out, usage: (e as ProviderError).usage, problems: [`The AI could not be asked for extra test cases: ${(e as Error).message}`] }
  }
  const picked = pickCases(answer, casesOfText(base), await contractOf(sandbox, box.use))
  if (picked.cases.length) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, addTo(base, box.use.split('/')[1], picked.cases))
  }
  return { ...out, added: picked.cases.length, problems: picked.problems }
}
