import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { ComponentDef } from '@ap/core'
import { createRegistry } from '@ap/components'
import { catalogOf, frozenDrift, readBlueprintSamples, rebuildCheck } from '@ap/builder'
import { blueprints, createBlueprintRegistry } from '../blueprints/index.ts'

/**
 * Checks that every generated client folder can be made again from its spec.json.
 *   pnpm rebuild:check                  every folder under clients/<workspace>/<name>/
 *   pnpm rebuild:check <folder...>      only these folders
 * Exits with 1 when a folder would generate other files than its last Generate made, or when accepted code
 * (frozen at Build accept) changed outside the console.
 */
const root = resolve(import.meta.dirname, '..')
const seen = new Set<string>()
const components: ComponentDef[] = blueprints.flatMap((b) => b.components).filter((d) => !seen.has(d.name) && !!seen.add(d.name))
const catalog = catalogOf(createRegistry(components))
const reg = createBlueprintRegistry()
const blueprintSource = (name: string) => {
  const bp = reg.get(name)
  return bp ? { name: bp.meta.name, title: bp.meta.title, samples: readBlueprintSamples(bp.dir), prompts: bp.prompts } : undefined
}

const dirsIn = (d: string) => (existsSync(d) ? readdirSync(d).map((n) => join(d, n)).filter((p) => statSync(p).isDirectory()) : [])
const args = process.argv.slice(2)
const folders = args.length ? args.map((a) => resolve(a)) : dirsIn(join(root, 'clients')).flatMap(dirsIn).filter((d) => existsSync(join(d, 'spec.json')))

let bad = 0
for (const dir of folders) {
  const r = rebuildCheck(dir, catalog, blueprintSource)
  const name = relative(root, dir).replace(/\\/g, '/')
  if (r.reason) console.log(`SKIP  ${name}: ${r.reason}`)
  else if (r.ok) console.log(`OK    ${name}: ${r.checked} files come out the same`)
  else {
    bad++
    console.log(`DIFF  ${name}`)
    if (r.specEdited) console.log('      spec.json was changed after the last Generate')
    for (const d of r.differs) console.log(`      ${d.was.padEnd(7)} ${d.path}`)
  }
  if (r.editedByHand.length) console.log(`      edited by hand (kept): ${r.editedByHand.join(', ')}`)
  const drift = frozenDrift(dir)
  if (drift.length) {
    bad++
    console.log(`FROZEN ${name}: accepted code changed after it was accepted`)
    for (const d of drift) for (const f of d.files) console.log(`      ${f.was.padEnd(7)} ${f.path}`)
  }
}
if (!folders.length) console.log('No generated client folders found.')
process.exit(bad ? 1 : 0)
