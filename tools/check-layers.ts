import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { COMPONENT_FOLDERS } from '../packages/core/src/component.ts'

/**
 * The layer rules from docs/architecture.md. Run: `pnpm lint:layers`.
 *
 * 1. A package may import only the packages listed for it. `components` never sees `adapters` or `runtime`,
 *    which is what keeps a component testable alone and runnable on any plane. Apps may import everything.
 *    Static imports, dynamic `import()` and `require()` are all checked, and so is a relative path that
 *    reaches into another package's folder.
 * 2. A component never imports another component. A file inside a kind folder (`agents/`, `code/` ...) may
 *    import only what sits directly in `components/src` (`define.ts`, `schemas.ts`, shared helpers), never a
 *    file of another kind folder or a sibling component. Only `index.ts` wires them together.
 */
export const ALLOWED: Record<string, string[]> = {
  core: [],
  ports: ['core'],
  runtime: ['core', 'ports'],
  adapters: ['core', 'ports'],
  services: ['core', 'ports'],
  components: ['core', 'ports'],
  quality: ['core', 'ports', 'services'],
  connectors: ['core', 'ports'],
  documents: ['core', 'ports', 'connectors'],
  blueprints: ['core', 'ports'],
}


export interface Violation {
  file: string
  imports: string
  reason: string
}

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (p.endsWith('.ts')) out.push(p)
  }
  return out
}

const IMPORT = /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]([^'"]+)['"]/g

export function checkLayers(root: string): Violation[] {
  const bad: Violation[] = []
  for (const [pkg, allowed] of Object.entries(ALLOWED)) {
    const pkgRoot = join(root, 'packages', pkg)
    const src = join(pkgRoot, 'src')
    for (const file of walk(src)) {
      const rel = relative(root, file).split(sep).join('/')
      const text = readFileSync(file, 'utf8')
      for (const m of text.matchAll(IMPORT)) {
        const spec = m[1]
        const pkgImport = /^@ap\/([a-z-]+)/.exec(spec)
        if (pkgImport) {
          const dep = pkgImport[1]
          if (dep !== pkg && !allowed.includes(dep)) bad.push({ file: rel, imports: `@ap/${dep}`, reason: `${pkg} may only import: ${allowed.join(', ') || 'nothing'}` })
          continue
        }
        if (!spec.startsWith('.')) continue
        const target = resolve(dirname(file), spec)
        const inPkg = target === pkgRoot || target.startsWith(pkgRoot + sep)
        if (!inPkg) {
          bad.push({ file: rel, imports: spec, reason: `a relative path may not leave the package ${pkg}; import it by its package name` })
          continue
        }
        if (pkg === 'components') {
          const fromFolder = relative(src, file).split(sep)[0]
          // index.ts of a folder is the one place that lists what the folder holds
          if (COMPONENT_FOLDERS.includes(fromFolder) && basename(file) !== 'index.ts') {
            const toParts = relative(src, target).split(sep)
            const toFolder = toParts.length > 1 ? toParts[0] : ''
            if (COMPONENT_FOLDERS.includes(toFolder)) {
              bad.push({ file: rel, imports: spec, reason: 'a component never imports another component; share code through components/src (schemas.ts, define.ts)' })
            }
          }
        }
      }
    }
  }
  return bad
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const bad = checkLayers(root)
  for (const b of bad) console.error(`${b.file}: imports ${b.imports} (${b.reason})`)
  if (bad.length) process.exit(1)
  console.log('layers ok')
}
