import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { WriteStatus } from './client.ts'

/**
 * Accepted code is frozen: once the owner accepts a Build, the component's contract, its test cases and its code are
 * recorded here. Generate will not rewrite the contract or cases of built code unless the owner says so, and the
 * rebuild check reports accepted code that changed outside the console.
 */
export const FROZEN_FILE = '.jiffy/frozen.json'

/** The files of a component that the accepted code was written and checked against. README.md is not one of them. */
export const FROZEN_PARTS = ['contract.ts', 'tests/cases.yaml', 'component.ts'] as const
/** The parts Generate makes. component.ts comes from Build or the Code tab, never from Generate. */
const GENERATED_PARTS = ['contract.ts', 'tests/cases.yaml']

export interface FrozenComponent {
  /** The Build that was accepted, when it came from one. */
  build?: string
  acceptedAt: string
  /** Path under the client folder -> sha256 of the text, with CRLF read as LF. */
  files: Record<string, string>
}

export interface FrozenRecord {
  version: 1
  /** Component name (`folder/name`) -> what was accepted. */
  components: Record<string, FrozenComponent>
  /** Components whose contract Generate changed after their code was accepted: the code must be built again. */
  stale: Record<string, { since: string }>
}

/** sha256 of a file's text, with CRLF read as LF. */
export const sha = (s: string) => createHash('sha256').update(s.replace(/\r\n/g, '\n')).digest('hex')
const empty = (): FrozenRecord => ({ version: 1, components: {}, stale: {} })
const partPath = (use: string, part: string) => `components/${use}/${part}`
const hasCode = (dir: string, use: string) => existsSync(join(dir, 'components', ...use.split('/'), 'component.ts'))

/** Component name of a path inside `components/<folder>/<name>/`, or undefined. */
export function componentOf(path: string): string | undefined {
  const m = /^components\/([^/]+)\/([^/]+)\//.exec(path.replace(/\\/g, '/'))
  return m ? `${m[1]}/${m[2]}` : undefined
}

export function readFrozen(dir: string): FrozenRecord {
  const f = join(dir, FROZEN_FILE)
  if (!existsSync(f)) return empty()
  try {
    const r = JSON.parse(readFileSync(f, 'utf8'))
    return { version: 1, components: r?.components ?? {}, stale: r?.stale ?? {} }
  } catch {
    return empty()
  }
}

export function writeFrozen(dir: string, r: FrozenRecord) {
  const f = join(dir, FROZEN_FILE)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, JSON.stringify(r, null, 2) + '\n')
}

const hashParts = (dir: string, use: string) =>
  Object.fromEntries(FROZEN_PARTS.map((p) => partPath(use, p)).filter((p) => existsSync(join(dir, p))).map((p) => [p, sha(readFileSync(join(dir, p), 'utf8'))]))

/** Records the accepted code of these components as it is on disk now, and clears any "build again" mark. */
export function freezeComponents(dir: string, uses: string[], o: { build?: string; now?: string } = {}): FrozenRecord {
  const r = readFrozen(dir)
  const at = o.now ?? new Date().toISOString()
  for (const use of new Set(uses)) {
    if (!hasCode(dir, use)) continue
    r.components[use] = { ...(o.build ? { build: o.build } : {}), acceptedAt: at, files: hashParts(dir, use) }
    delete r.stale[use]
  }
  writeFrozen(dir, r)
  return r
}

/** The owner saved new code through the Code tab: that is the accepted code now. */
export function refreezeCode(dir: string, use: string) {
  const r = readFrozen(dir)
  const p = partPath(use, 'component.ts')
  if (!r.components[use] || !existsSync(join(dir, p))) return
  r.components[use].files[p] = sha(readFileSync(join(dir, p), 'utf8'))
  writeFrozen(dir, r)
}

export interface FrozenWrite {
  use: string
  /** The contract or case files Generate would rewrite. */
  files: string[]
}

/**
 * Components with built code whose contract or test cases a Generate would rewrite. `plan` is planWrite's result.
 * A component counts as built when its component.ts is in the folder, accepted before freezing existed or not.
 * Components already marked "build again" are not listed: the owner agreed to that change.
 */
export function frozenWrites(dir: string, plan: { path: string; status: WriteStatus }[]): FrozenWrite[] {
  const stale = readFrozen(dir).stale
  const by = new Map<string, string[]>()
  for (const f of plan) {
    if (f.status !== 'changed' && f.status !== 'new') continue
    const use = componentOf(f.path)
    if (!use || stale[use] || !hasCode(dir, use)) continue
    if (!GENERATED_PARTS.some((p) => f.path.replace(/\\/g, '/') === partPath(use, p))) continue
    by.set(use, [...(by.get(use) ?? []), f.path])
  }
  return [...by].map(([use, files]) => ({ use, files })).sort((a, b) => a.use.localeCompare(b.use))
}

/** After a Generate the owner allowed: these components keep their old code but must be built again. */
export function markStale(dir: string, uses: string[], now = new Date().toISOString()) {
  if (!uses.length) return
  const r = readFrozen(dir)
  for (const u of uses) r.stale[u] = { since: now }
  writeFrozen(dir, r)
}

export interface FrozenDrift {
  use: string
  /** Files that are not what was accepted, and how. */
  files: { path: string; was: 'changed' | 'gone' }[]
}

/** Accepted components whose contract, cases or code changed after they were accepted, outside Generate and the Code tab. */
export function frozenDrift(dir: string): FrozenDrift[] {
  const r = readFrozen(dir)
  const out: FrozenDrift[] = []
  for (const [use, c] of Object.entries(r.components)) {
    if (r.stale[use]) continue
    const files: FrozenDrift['files'] = []
    for (const [p, h] of Object.entries(c.files)) {
      const f = join(dir, p)
      if (!existsSync(f)) files.push({ path: p, was: 'gone' })
      else if (sha(readFileSync(f, 'utf8')) !== h) files.push({ path: p, was: 'changed' })
    }
    if (files.length) out.push({ use, files: files.sort((x, y) => x.path.localeCompare(y.path)) })
  }
  return out.sort((a, b) => a.use.localeCompare(b.use))
}
