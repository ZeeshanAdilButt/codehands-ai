import { z } from 'zod'

/** What the customer says, as they write it. Nothing here is money: what a claim is worth is worked out from the order. */
export const Complaint = z.object({
  orderNumber: z.string().nullish(),
  problem: z.enum(['missing', 'wrong_item', 'damaged']).nullish(),
  code: z.string().nullish(),
  qty: z.string().nullish(),
})
export type Complaint = z.infer<typeof Complaint>

/** The credit as it is shown to the people who approve it, and as it is written. */
export const Credit = z.object({
  customerId: z.string().nullable(),
  customerName: z.string().nullable(),
  /** Who gets the letter. */
  to: z.string(),
  orderNumber: z.string(),
  item: z.string(),
  problem: z.string(),
  qty: z.number(),
  price: z.number(),
  amount: z.number(),
})
export type Credit = z.infer<typeof Credit>

export const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
