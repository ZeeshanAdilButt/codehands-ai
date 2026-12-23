/**
 * What a test case written by a person must look like, and the two file formats cases travel in (JSON and CSV).
 * No database here: `TestService` stores what these functions accept.
 */

export interface CaseContent {
  name: string
  input: unknown
  expected: unknown
  tags: string[]
}

export type CaseFormat = 'json' | 'csv'
export const MAX_IMPORT_CASES = 10_000

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)

/** How many values an expected output really asks about: none means it would pass whatever the run produced. */
export function leafCount(v: unknown): number {
  return v !== null && typeof v === 'object' ? Object.values(v).reduce((n: number, x) => n + leafCount(x), 0) : 1
}

export function nameProblem(name: unknown): string | undefined {
  if (typeof name !== 'string' || !name.trim()) return 'name is missing'
}

export function inputProblem(input: unknown): string | undefined {
  if (input === undefined || input === null) return 'input is missing'
}

/** A run's result is `{ "nodes": { "<box>": {...} } }`, and that is what a case is compared with. */
export function expectedProblem(expected: unknown): string | undefined {
  if (expected === undefined || expected === null) return 'expected is missing'
  if (!isObject(expected) || !isObject(expected.nodes)) return 'expected must look like a run result: {"nodes": {"<box>": {"<field>": <value>}}}'
  if (leafCount(expected.nodes) === 0) return 'expected has no fields to compare'
}

export function tagsProblem(tags: unknown): string | undefined {
  if (tags === undefined) return
  if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) return 'tags must be a list of words'
  if (tags.some((t: string) => /[,;]/.test(t))) return 'tags cannot contain a comma or a semicolon'
}

export const cleanTags = (tags: unknown): string[] => [...new Set(((tags ?? []) as string[]).map((t) => t.trim()).filter(Boolean))]

export function checkCase(raw: { name?: unknown; input?: unknown; expected?: unknown; tags?: unknown }): { value: CaseContent; problems: [] } | { value?: undefined; problems: string[] } {
  const problems = [nameProblem(raw.name), inputProblem(raw.input), expectedProblem(raw.expected), tagsProblem(raw.tags)].filter((p): p is string => !!p)
  if (problems.length) return { problems }
  return { value: { name: (raw.name as string).trim(), input: raw.input, expected: raw.expected, tags: cleanTags(raw.tags) }, problems: [] }
}

// ---- CSV ----------------------------------------------------------------------------------------------------

/** Comma separated values as a spreadsheet writes them: quoted cells may hold commas, line breaks and doubled quotes. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cell = ''
  let quoted = false
  let closed = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quoted) {
      if (ch !== '"') cell += ch
      else if (text[i + 1] === '"') { cell += '"'; i++ }
      else { quoted = false; closed = true }
    } else if (ch === ',') {
      row.push(cell); cell = ''; closed = false
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++
      row.push(cell); rows.push(row); row = []; cell = ''; closed = false
    } else if (closed) {
      throw new Error(`row ${rows.length + 1} has text after a closing quote; double a quote that is part of a value`)
    } else if (ch === '"' && cell === '') {
      quoted = true
    } else cell += ch
  }
  if (quoted) throw new Error(`row ${rows.length + 1} opens a quote that is never closed`)
  if (cell !== '' || row.length || closed) { row.push(cell); rows.push(row) }
  return rows
}

// A spreadsheet runs a cell that starts with one of these as a formula. Such a cell is written with a leading quote.
const FORMULA = /^[=+\-@\t\r]/
const guard = (v: string) => (FORMULA.test(v) ? `'${v}` : v)
const unguard = (v: string) => (v.startsWith("'") && FORMULA.test(v.slice(1)) ? v.slice(1) : v)
const quote = (v: string) => `"${v.replaceAll('"', '""')}"`

export function formatCases(cases: CaseContent[], format: CaseFormat): string {
  if (format === 'json') return `${JSON.stringify(cases.map((c) => ({ name: c.name, input: c.input, expected: c.expected, tags: c.tags })), null, 2)}\n`
  const rows = cases.map((c) => [guard(c.name), JSON.stringify(c.input), JSON.stringify(c.expected), guard(c.tags.join('; '))].map(quote).join(','))
  // the byte order mark makes Excel read the file as UTF-8
  return `\uFEFF${['name,input,expected,tags', ...rows].join('\r\n')}\r\n`
}

/** Every case in the file, or every reason it cannot be taken. Nothing is taken from a file that has a problem. */
export function parseCases(text: string, format: CaseFormat): { cases: CaseContent[]; errors: string[] } {
  const cases: CaseContent[] = []
  const errors: string[] = []
  const take = (label: string, raw: Parameters<typeof checkCase>[0], unreadable: Record<string, string> = {}) => {
    const c = checkCase(raw)
    const bad = Object.keys(unreadable)
    // a cell that could not be read is reported as such, not also as missing
    const problems = [...Object.values(unreadable), ...c.problems.filter((p) => !bad.some((k) => p.startsWith(k)))]
    if (problems.length) errors.push(`${label}: ${problems.join('; ')}`)
    else if (c.value) cases.push(c.value)
  }
  const fail = (why: string) => ({ cases: [], errors: [why] })
  const body = text.replace(/^\uFEFF/, '')

  if (format === 'json') {
    let data: unknown
    try {
      data = JSON.parse(body)
    } catch (e) {
      return fail(`The file is not valid JSON: ${(e as Error).message}`)
    }
    const list = isObject(data) && Array.isArray(data.cases) ? data.cases : data
    if (!Array.isArray(list)) return fail('The JSON must be a list of cases, each with name, input, expected and optionally tags.')
    if (list.length > MAX_IMPORT_CASES) return fail(`A file may hold at most ${MAX_IMPORT_CASES} cases; this one has ${list.length}. Split it into smaller files.`)
    list.forEach((item, i) => (isObject(item) ? take(`Case ${i + 1}`, item) : errors.push(`Case ${i + 1}: it is not an object with name, input and expected`)))
  } else {
    let rows: string[][]
    try {
      rows = parseCsv(body)
    } catch (e) {
      return fail(`The CSV cannot be read: ${(e as Error).message}.`)
    }
    const [head, ...data] = rows
    if (!head) return fail('There are no cases in the file.')
    const columns = head.map((h) => h.trim().toLowerCase())
    const at = (k: string) => columns.indexOf(k)
    if (['name', 'input', 'expected'].some((k) => at(k) < 0)) return fail('The first line must name the columns name, input and expected (tags is optional), separated by commas.')
    if (data.length > MAX_IMPORT_CASES) return fail(`A file may hold at most ${MAX_IMPORT_CASES} cases; this one has ${data.length} rows. Split it into smaller files.`)
    data.forEach((cells, i) => {
      if (cells.every((c) => !c.trim())) return
      // the number a spreadsheet shows: the header is row 1
      const label = `Row ${i + 2}`
      if (cells.slice(columns.length).some((c) => c.trim())) {
        errors.push(`${label}: it has more cells than the first line has columns; put quotes around a cell that contains commas`)
        return
      }
      const unreadable: Record<string, string> = {}
      const jsonCell = (k: 'input' | 'expected') => {
        const v = (cells[at(k)] ?? '').trim()
        if (!v) return undefined
        try {
          return JSON.parse(v)
        } catch {
          unreadable[k] = `${k} is not valid JSON`
          return undefined
        }
      }
      const input = jsonCell('input')
      const expected = jsonCell('expected')
      const tags = (cells[at('tags')] ?? '').trim()
      take(label, { name: unguard(cells[at('name')] ?? ''), input, expected, tags: unguard(tags).split(';').map((t) => t.trim()).filter(Boolean) }, unreadable)
    })
  }
  if (!cases.length && !errors.length) errors.push('There are no cases in the file.')
  return { cases, errors }
}
