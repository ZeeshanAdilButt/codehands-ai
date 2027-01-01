import { BlueprintRegistry } from '@ap/blueprints'
import type { ComponentDef } from '@ap/core'
import orderIntake from './order-intake/index.ts'
import invoiceMatching from './invoice-matching/index.ts'
import supportTicketTriage from './support-ticket-triage/index.ts'
import leadQualifying from './lead-qualifying/index.ts'
import documentIntake from './document-intake/index.ts'
import nordlineIntake from './nordline-intake/index.ts'
import wrongDelivery from './wrong-delivery/index.ts'
import referralLetters from './referral-letters/index.ts'
import claimFirstNotice from './claim-first-notice/index.ts'
import contractPlaybook from './contract-playbook/index.ts'
import lessonReview from './lesson-review/index.ts'
import businessCustomerFile from './business-customer-file/index.ts'
import recordMigration from './record-migration/index.ts'

/**
 * Every blueprint in the library. Add a new folder, then add it here.
 * `code-change` is not listed: no process starts a code runner, so it could not run.
 */
export const blueprints = [orderIntake, invoiceMatching, supportTicketTriage, leadQualifying, documentIntake, nordlineIntake, wrongDelivery, referralLetters, claimFirstNotice, contractPlaybook, lessonReview]
export const blueprints = [orderIntake, invoiceMatching, supportTicketTriage, leadQualifying, documentIntake, nordlineIntake, wrongDelivery,
  businessCustomerFile, recordMigration]

/** The boxes of every blueprint, each once. The console, the API and the workers load the same ones, so a workflow runs on all of them. */
export function blueprintComponents(): ComponentDef[] {
  const byName = new Map<string, ComponentDef>()
  for (const d of blueprints.flatMap((b) => b.components)) if (!byName.has(d.name)) byName.set(d.name, d)
  return [...byName.values()]
}

export function createBlueprintRegistry(): BlueprintRegistry {
  const r = new BlueprintRegistry()
  for (const b of blueprints) r.add(b)
  return r
}
