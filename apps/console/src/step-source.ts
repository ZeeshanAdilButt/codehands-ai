import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ConsoleContext } from './context.ts'

export const STEP_NAME = /^[a-z]+(-[a-z]+)*\/[a-z0-9]+(-[a-z0-9]+)*$/

export interface PlatformStep {
  origin: 'library' | 'blueprint'
  /** Full path. */
  file: string
  /** The path as people know it, inside the platform's own source. */
  shown: string
  /** The blueprint it came with. */
  blueprint?: { name: string; title: string; dir: string }
}

/** `name: 'code/match-purchase-order'` in a component file: the one place where a step says what it is called. */
export const NAME_LINE = /\bname:\s*'([a-z-]+\/[a-z0-9-]+)'/g

const blueprintSteps = new WeakMap<ConsoleContext['blueprints'], Map<string, PlatformStep>>()

/** Where the code of a step that comes with the platform is. A blueprint names its files freely, so they are read once. */
export function platformStep(c: Pick<ConsoleContext, 'librarySrc' | 'blueprints'>, use: string): PlatformStep | undefined {
  if (!STEP_NAME.test(use)) return undefined
  const lib = join(c.librarySrc, `${use}.ts`)
  if (existsSync(lib)) return { origin: 'library', file: lib, shown: `packages/components/src/${use}.ts` }
  let known = blueprintSteps.get(c.blueprints)
  if (!known) {
    known = new Map()
    for (const bp of c.blueprints.list()) {
      const dir = join(bp.dir, 'components')
      for (const n of existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith('.ts')) : []) {
        const file = join(dir, n)
        const names = [...readFileSync(file, 'utf8').matchAll(NAME_LINE)].map((m) => m[1])
        if (names.length === 1) known.set(names[0], { origin: 'blueprint', file, shown: `blueprints/${bp.meta.name}/components/${n}`, blueprint: { name: bp.meta.name, title: bp.meta.title, dir: bp.dir } })
      }
    }
    blueprintSteps.set(c.blueprints, known)
  }
  return known.get(use)
}
