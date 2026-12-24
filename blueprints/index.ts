import { BlueprintRegistry } from '@ap/blueprints'
import orderIntake from './order-intake/index.ts'
import invoiceMatching from './invoice-matching/index.ts'
import supportTicketTriage from './support-ticket-triage/index.ts'
import leadQualifying from './lead-qualifying/index.ts'
import documentIntake from './document-intake/index.ts'

/**
 * Every blueprint in the library. Add a new folder, then add it here.
 * `code-change` is not listed: no process starts a code runner, so it could not run.
 */
export const blueprints = [orderIntake, invoiceMatching, supportTicketTriage, leadQualifying, documentIntake]

export function createBlueprintRegistry(): BlueprintRegistry {
  const r = new BlueprintRegistry()
  for (const b of blueprints) r.add(b)
  return r
}
