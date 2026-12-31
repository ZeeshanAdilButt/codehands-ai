import { seedBlueprint, type Platform } from '@ap/control-api'
import { existsSync, writeFileSync } from 'node:fs'
import { blueprints } from '../../../blueprints/index.ts'
import { DEMO_TENANT } from '../../console/src/context.ts'

/** Ready to run beside the order workflow, which the server's own code sets up. The others pretend to have a database too, and each one of those costs a second and a lot of memory. */
const SAMPLES = ['support-ticket-triage', 'document-intake']
const DONE = '/data/samples.json'

/** On the first visit only: a sample somebody removes or changes later stays as they left it. */
export async function addSamples(p: Platform): Promise<void> {
  if (existsSync(DONE)) return
  for (const name of SAMPLES) await seedBlueprint(p, blueprints.find((b) => b.meta.name === name)!, DEMO_TENANT)
  writeFileSync(DONE, JSON.stringify(SAMPLES))
}
