import { z } from 'zod'

/** Something a person has to look at. `point` names it, so that a note stays with it when the file is put together again. */
export const Point = z.object({ point: z.string(), what: z.string() })
export type Point = z.infer<typeof Point>

/** What one document says about the applicant. Values a document does not give are left out. */
export const Source = z.object({
  name: z.string(),
  /** A model copied it from a scan, so a digit can be wrong. */
  scan: z.boolean(),
  answers: z.record(z.string(), z.any()),
})
export type Source = z.infer<typeof Source>

/** The file as the people see it, correct it and approve it, and as it is stored. */
export const CustomerFile = z.object({
  record: z.literal('business customer file'),
  company: z.string(),
  /** What the register is asked for. */
  register: z.object({ number: z.string() }),
  address: z.string(),
  directors: z.string(),
  applied: z.string(),
  /**
   * Everybody the lists of shareholders lead to, the largest part first. `person` says why this holder was taken for a person:
   * the paper says so, by the name only, or named as trustee in a deed. It is empty for an owner the analyst added.
   */
  owners: z.array(z.object({ name: z.string(), percent: z.number(), how: z.string(), person: z.string().default('') })),
  papers: z.array(z.object({ file: z.string(), kind: z.string(), about: z.string(), dated: z.string(), read: z.string() })),
  /** What was found, and the note of the analyst on how it was cleared up. */
  open: z.array(z.object({ point: z.string(), what: z.string(), resolved: z.string() })),
  not_covered: z.string(),
})
export type CustomerFile = z.infer<typeof CustomerFile>

const words = (s: string) => s.toLowerCase().replace(/[.,;]/g, ' ').replace(/\s+/g, ' ').trim()

/** "Limited" and "Ltd" are one legal form. Any other word counts, such as the "(North)" of another company. */
export const companyKey = (s: string) => words(s).replace(/\blimited\b/g, 'ltd')
export const numberKey = (s: string) => s.replace(/[^\p{L}\d]/gu, '').toUpperCase()
/** "Lundh, Petra" and "Petra Lundh" are one name. */
export const personKey = (s: string) => words(s.includes(',') ? s.split(',').reverse().join(' ') : s)

const STREET: Record<string, string> = { st: 'street', str: 'street', rd: 'road', ave: 'avenue', av: 'avenue', ln: 'lane', sq: 'square', bldg: 'building', fl: 'floor', no: '' }
/** An address without the ways to shorten a word. A missing house number or another town still makes it another address. */
export const addressKey = (s: string) => words(s).split(' ').map((w) => STREET[w] ?? w).filter(Boolean).join(' ')
