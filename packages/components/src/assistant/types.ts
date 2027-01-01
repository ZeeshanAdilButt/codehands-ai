import { z } from 'zod'
import { DEFAULT_ASSISTANT_SETTINGS as D, HANDOVER_RULES, SOURCE_DETAILS, type AssistantHistoryTurn, type AssistantReply, type AssistantSettings, type AssistantTurnInput } from '@ap/ports'

/**
 * The shapes of `@ap/ports` (assistants.ts) as schemas, for the chat trigger, the assistant box and whoever takes
 * settings from a person. Every field of the settings has a default, so settings written by hand in a workflow may
 * name only what they change, and settings saved before a field existed still load.
 */

/** The most model steps one turn may take, whatever the settings say. */
export const MAX_ASSISTANT_STEPS = 12

const Handover = z.object({
  whenAsked: z.boolean().default(D.handover.whenAsked),
  afterMisses: z.number().int().min(0).default(D.handover.afterMisses),
  topics: z.array(z.string()).default(D.handover.topics),
  to: z.string().default(D.handover.to),
  message: z.string().default(D.handover.message),
})
const Show = z.object({
  customer: z.enum(SOURCE_DETAILS).default(D.show.customer),
  admin: z.enum(['none', 'full']).default(D.show.admin),
})

export const AssistantSettingsSchema = z.object({
  instructions: z.string().default(D.instructions),
  model: z.string().default(D.model),
  knowledge: z.array(z.string()).default(D.knowledge),
  customerKnowledge: z.boolean().default(D.customerKnowledge),
  tables: z.array(z.string()).default(D.tables),
  // a table name with the column that holds the customer key, or null for a table that all customers share
  tableCustomer: z.record(z.string(), z.string().min(1).nullable()).default(D.tableCustomer),
  tools: z.array(z.string()).default(D.tools),
  grounded: z.boolean().default(D.grounded),
  nothingFound: z.string().default(D.nothingFound),
  followUps: z.enum(['rewrite', 'as-is']).default(D.followUps),
  history: z.number().int().min(0).max(50).default(D.history),
  maxSteps: z.number().int().min(1).max(MAX_ASSISTANT_STEPS).default(D.maxSteps),
  // `prefault`: a missing part is read as an empty one, so its own defaults fill it
  show: Show.prefault({}),
  handover: Handover.prefault({}),
  api: z.boolean().default(D.api),
}) satisfies z.ZodType<AssistantSettings>

export const AssistantHistoryTurnSchema = z.object({
  role: z.enum(['customer', 'assistant', 'person']),
  text: z.string(),
}) satisfies z.ZodType<AssistantHistoryTurn>

/** What a run of an assistant's workflow starts with. */
export const AssistantTurnInputSchema = z.object({
  assistant: z.string().default(''),
  settings: AssistantSettingsSchema.prefault({}),
  conversation: z.string().default(''),
  message: z.string().min(1),
  history: z.array(AssistantHistoryTurnSchema).default([]),
  misses: z.number().int().min(0).default(0),
}) satisfies z.ZodType<AssistantTurnInput>

export const AssistantSourceSchema = z.object({
  n: z.number().int(),
  id: z.string(),
  base: z.string(),
  document: z.string(),
  title: z.string(),
  heading: z.string().optional(),
  page: z.number(),
  text: z.string(),
  match: z.number(),
  by: z.array(z.string()),
  link: z.string().optional(),
})
export const AssistantStepSchema = z.object({
  kind: z.enum(['rewrite', 'search', 'tool', 'model', 'check']),
  name: z.string(),
  detail: z.string(),
  found: z.number().optional(),
})

/** What the assistant box gives back for one turn. `handover` is null, never left out, so a rule can ask `data.handover exists`. */
export const AssistantReplySchema = z.object({
  answer: z.string(),
  found: z.boolean(),
  question: z.string(),
  sources: z.array(AssistantSourceSchema),
  cites: z.array(z.number().int()),
  steps: z.array(AssistantStepSchema),
  handover: z.object({ rule: z.enum(HANDOVER_RULES), reason: z.string() }).nullable(),
  // The data of the review of a handover: titles of documents, and nothing of what was read in them. Always there,
  // because a workflow may only map a value to the review box that cannot be missing.
  forPerson: z.object({ question: z.string(), answer: z.string(), sources: z.array(z.string()) }),
}) satisfies z.ZodType<AssistantReply>
