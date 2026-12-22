import { createBlueprintRegistry } from '../blueprints/index.ts'
import { runBlueprintTests } from '@ap/control-api'

/**
 * The blueprint library from the command line.
 *   pnpm blueprints                 list every blueprint
 *   pnpm blueprints search <words>  the closest blueprints to what an owner says
 *   pnpm blueprints run [name]      run the test set of one (or every) blueprint in the demo engine, with fakes
 */
const reg = createBlueprintRegistry()
const [cmd = 'list', ...rest] = process.argv.slice(2)

if (cmd === 'list') {
  for (const b of reg.list()) console.log(`${b.meta.name.padEnd(24)} ${b.meta.title}\n${' '.repeat(25)}for ${b.meta.business_types.join(', ')}; uses ${b.componentsUsed.join(', ')}`)
} else if (cmd === 'search') {
  const hits = reg.search({ text: rest.join(' ') })
  if (!hits.length) console.log('nothing matches')
  for (const h of hits) console.log(`${String(h.score).padStart(3)}  ${h.blueprint.meta.name.padEnd(24)} ${h.why.join('; ')}`)
} else if (cmd === 'run') {
  const names = rest.length ? rest : reg.list().map((b) => b.meta.name)
  let bad = 0
  for (const n of names) {
    const bp = reg.get(n)
    if (!bp) {
      console.error(`no blueprint called ${n}`)
      process.exit(1)
    }
    const r = await runBlueprintTests(bp)
    console.log(`${n.padEnd(24)} ${r.passed}/${r.total} cases pass`)
    for (const c of r.results.filter((x) => !x.ok)) {
      bad++
      console.log(`  FAILED ${c.name}: ${c.problems.join('; ')}`)
    }
  }
  process.exit(bad ? 1 : 0)
} else {
  console.error('usage: blueprints [list | search <words> | run [name...]]')
  process.exit(1)
}
