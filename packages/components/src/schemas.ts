import { z } from 'zod'

/** Shared shapes (DTOs). Each one gives the type, the run-time check, the JSON schema for the model and the form for the UI. */
export const AttachmentRef = z.object({
  filename: z.string(),
  contentType: z.string(),
  /** Key in object storage. */
  ref: z.string(),
})

export const LineItem = z.object({
  sku: z.string().optional(),
  description: z.string(),
  /** Pieces ordered. Zero and negative are refused: a negative line would pass every total check and create a credit order. */
  qty: z.number().positive(),
  unitPrice: z.number().optional(),
})

export const OrderDraft = z.object({
  customerName: z.string().optional(),
  poNumber: z.string().optional(),
  currency: z.string().default('USD'),
  lines: z.array(LineItem).min(1),
  notes: z.string().optional(),
})
export type OrderDraft = z.infer<typeof OrderDraft>

export const VerifiedLine = LineItem.extend({
  productId: z.string().nullable(),
  found: z.boolean(),
  erpPrice: z.number().nullable(),
  priceOk: z.boolean(),
})

export const VerifiedOrder = z.object({
  customerName: z.string().optional(),
  poNumber: z.string().optional(),
  currency: z.string(),
  customerId: z.string().nullable(),
  customerFound: z.boolean(),
  lines: z.array(VerifiedLine),
  allFound: z.boolean(),
  total: z.number(),
})
export type VerifiedOrder = z.infer<typeof VerifiedOrder>

/** The domain in what a mail says about its sender. */
export const domainOf = (from: string) => (/@([^>\s]+)/.exec(from)?.[1] ?? from).toLowerCase()
