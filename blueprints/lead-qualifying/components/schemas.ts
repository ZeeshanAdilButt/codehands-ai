import { z } from 'zod'

/** What a web form gives us about a person who got in touch. */
export const LeadFields = z.object({
  name: z.string(),
  email: z.string(),
  company: z.string().optional(),
  message: z.string(),
  /** Monthly budget in USD, if the form asks. */
  budget: z.number().optional(),
  teamSize: z.number().optional(),
  source: z.string().optional(),
  emailDomain: z.string(),
  freeMail: z.boolean(),
})
export type LeadFields = z.infer<typeof LeadFields>

export const CrmCheck = z.object({
  existingContact: z.boolean(),
  existingStatus: z.string().nullable(),
  knownAccount: z.boolean(),
  accountOwner: z.string().nullable(),
})
export type CrmCheck = z.infer<typeof CrmCheck>

export const Scoring = z.object({
  score: z.number().int().min(0).max(100),
  fit: z.enum(['hot', 'warm', 'cold']),
  reasons: z.array(z.string()).min(1),
  nextStep: z.string(),
})
export type Scoring = z.infer<typeof Scoring>
