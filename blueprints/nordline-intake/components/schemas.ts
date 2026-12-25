import { z } from 'zod'

/**
 * What the reader gives back: every value as it is written on the page, with the row it stands in. Turning "1.200" into a
 * number needs to know who wrote it, so that is not the reader's job.
 */
export const ReadLine = z.object({
  code: z.string(),
  qty: z.string(),
  price: z.string().nullish(),
  amount: z.string().nullish(),
  row: z.string(),
})
export const ReadOrder = z.object({
  orderNumber: z.string().nullish(),
  lines: z.array(ReadLine),
  total: z.string().nullish(),
})

/** The order as Nordline would book it: own product codes, numbers, and the prices that count. */
export const Order = z.object({
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  poNumber: z.string().nullable(),
  lines: z.array(z.object({
    /** What the customer wrote. */
    code: z.string(),
    /** Nordline's own product. Empty when nobody knows the code. */
    item: z.string().nullable(),
    qty: z.number().nullable(),
    price: z.number().nullable(),
    amount: z.number().nullable(),
  })),
  total: z.number(),
})
export type Order = z.infer<typeof Order>

/** A supplier's packing list, as written and as it goes into the books. */
export const ReadList = z.object({
  listNumber: z.string().nullish(),
  poNumber: z.string().nullish(),
  lines: z.array(z.object({ code: z.string(), qty: z.string(), cartons: z.string().nullish(), row: z.string() })),
})
export const Receipt = z.object({
  listNumber: z.string().nullable(),
  poNumber: z.string().nullable(),
  supplierId: z.string().nullable(),
  lines: z.array(z.object({ item: z.string(), qty: z.number().nullable(), cartons: z.number().nullable() })),
})
export type Receipt = z.infer<typeof Receipt>

/** One check and the sentences for the person, when it did not pass. */
export const Checked = z.object({ name: z.string(), ok: z.boolean() })
export type Problems = Record<string, string[]>
export const outcome = (problems: Problems) => ({
  checks: Object.entries(problems).map(([name, found]) => ({ name, ok: !found.length })),
  failed: Object.values(problems).flat(),
  passed: Object.values(problems).every((found) => !found.length),
})

export const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const cents = (n: number) => Math.round(n * 100) / 100
/** Spaces and tabs are not what we compare. */
export const flat = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()
