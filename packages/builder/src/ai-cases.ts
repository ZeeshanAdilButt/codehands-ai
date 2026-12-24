import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { tryParseJson, type AiProvider, type ProviderError, type Usage } from '@ap/ai-providers'
import { importComponent } from './client.ts'
import { checkPart } from './isolation/stand-in.ts'
import { readFrozen } from './freeze.ts'
import { addTo, canAddTo, casesOfText, casesPath, textOf, withoutAiCases, type BoxCase } from './case-file.ts'

/**
 * Extra test cases for a box, asked of the provider before it writes the box's code. They go into the box's
 * tests/cases.yaml, marked `writtenBy: AI`; the cases already there are never changed. The code must pass them.
 */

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
type Contract = { config?: unknown; input?: Schema; output?: Schema }

/**
 * The box's contract, or undefined when it cannot be loaded. Loaded from a throwaway copy: a module stays in memory under
 * its path, and the code writer may still change these files.
 */
export async function contractOf(sandbox: string, use: string): Promise<Contract | undefined> {
  const copy = `${sandbox}-contract`
  try {
    cpSync(sandbox, copy, { recursive: true, filter: () => true })
    return (await importComponent(join(copy, 'components', use, 'contract.ts'))) as Contract
  } catch {
    return undefined
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Why a case of the provider cannot be used, or the case as it will be written. */
async function usable(raw: Record<string, unknown>, have: BoxCase[], contract: Contract): Promise<BoxCase | string> {
  const kind = String(raw.kind ?? '').toLowerCase().replace(/[_-]+/g, ' ')
  if (!(CASE_KINDS as readonly string[]).includes(kind)) return 'it does not say whether it is a normal, edge or bad input case'
  if (!isObject(raw.input)) return 'it has no input object'
  if (/<\w+>/.test(JSON.stringify(raw.input))) return 'its input is a placeholder'
  if (have.some((h) => isDeepStrictEqual(h.input, raw.input))) return 'a case with this input is already there'
  const base = { writtenBy: 'AI', kind, input: raw.input }
  if (raw.refused === true) return { ...base, refused: true }
  try {
    if (contract.input && (await checkPart(contract, 'input', raw.input))) return 'its input does not fit the contract'
  } catch {
    return 'its input could not be checked against the contract'
  }
  if (typeof raw.expect === 'string' && raw.expect.trim()) return { ...base, expect: raw.expect.trim() }
  if (!isObject(raw.expect) || !Object.keys(raw.expect).length) return 'it expects nothing that could be checked'
  const fields = Object.keys(contract.output?.shape ?? {})
  const unknown = fields.length ? Object.keys(raw.expect).filter((k) => !fields.includes(k)) : []
  if (unknown.length) return `it expects ${unknown.join(', ')}, which the box does not return`
  return { ...base, expect: raw.expect }
}

async function pickCases(answer: string, have: BoxCase[], contract: Contract): Promise<{ cases: BoxCase[]; problems: string[] }> {
  const list = (tryParseJson(answer) as { cases?: unknown } | undefined)?.cases
  const cases: BoxCase[] = []
  const problems: string[] = []
  const names = new Set(have.map((c) => String(c.name)))
  for (const raw of Array.isArray(list) ? list.filter(isObject) : []) {
    const wanted = String(raw.name ?? '').trim().slice(0, 120) || 'case'
    const c = cases.length >= MAX_AI_CASES ? `at most ${MAX_AI_CASES} cases are added` : await usable(raw, [...have, ...cases], contract)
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
  // cases written for the old contract go, whether or not new ones come
  if (base !== text) writeFileSync(file, base!)
  const contract = await contractOf(sandbox, box.use)
  if (!contract) return skip('Its contract.ts could not be loaded, so new cases could not be checked against it and none were asked for.')
  out.asked = true
  let answer: string
  try {
    const res = await provider.chat({ system: CASES_SYSTEM, prompt: casesPrompt(sandbox, box, base), purpose: 'test-cases' })
    answer = res.text
    out.usage = res.usage
  } catch (e) {
    return { ...out, usage: (e as ProviderError).usage, problems: [`The AI could not be asked for extra test cases: ${(e as Error).message}`] }
  }
  const picked = await pickCases(answer, casesOfText(base), contract)
  if (picked.cases.length) {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, addTo(base, box.use.split('/')[1], picked.cases))
  }
  return { ...out, added: picked.cases.length, problems: picked.problems }
}
