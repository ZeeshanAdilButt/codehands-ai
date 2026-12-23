import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Document, isMap, isSeq, parse as parseYaml, parseDocument, type YAMLSeq } from 'yaml'

/** A box's tests/cases.yaml as text: reading it, and adding to it without losing what is there. */

/** One case of a box. `refused`: bad input, so the contract must reject it or `run` must throw. */
export type BoxCase = { name?: string; input?: unknown; expect?: unknown; refused?: unknown; writtenBy?: unknown; kind?: unknown }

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
export function canAddTo(text: string | undefined): boolean {
  if (!text?.trim()) return true
  const doc = parseDocument(text)
  if (doc.errors.length || (doc.contents !== null && !isMap(doc.contents))) return false
  const cases = doc.get('cases')
  return cases === undefined || cases === null || isSeq(cases)
}

/** The same text with these cases at the end. What is there, comments included, stays. Call only when `canAddTo`. */
export function addTo(text: string | undefined, box: string, cases: BoxCase[]): string {
  const doc: Document = text?.trim() ? parseDocument(text) : new Document({ box, cases: [] })
  if (!isSeq(doc.get('cases'))) doc.set('cases', doc.createNode([]))
  const seq = doc.get('cases') as YAMLSeq
  seq.flow = false
  for (const c of cases) seq.add(doc.createNode(c))
  return doc.toString({ lineWidth: 0 })
}

export function withoutAiCases(text: string): string {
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

/**
 * A file of a client folder without what was added to it after Generate wrote it: the AI cases of a box's cases.yaml.
 * Generate and the rebuild check compare this, so added cases are not mistaken for a hand edit of the owner.
 */
export function asGenerated(path: string, content: string): string {
  return /^components\/[^/]+\/[^/]+\/tests\/cases\.yaml$/.test(path) && /writtenBy: AI/.test(content) ? withoutAiCases(content) : content
}
