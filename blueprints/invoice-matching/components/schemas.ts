import { z } from 'zod'

export const InvoiceLine = z.object({
  sku: z.string().optional(),
  description: z.string(),
  qty: z.number(),
  unitPrice: z.number(),
})

export const InvoiceDraft = z.object({
  vendorName: z.string(),
  invoiceNumber: z.string(),
  poNumber: z.string().optional(),
  currency: z.string().default('USD'),
  total: z.number(),
  lines: z.array(InvoiceLine).min(1),
})
export type InvoiceDraft = z.infer<typeof InvoiceDraft>

export const MatchResult = z.object({
  invoiceNumber: z.string(),
  poNumber: z.string().nullable(),
  poFound: z.boolean(),
  vendorMatches: z.boolean(),
  duplicate: z.boolean(),
  lines: z.array(z.object({
    sku: z.string().nullable(),
    description: z.string(),
    invoicedQty: z.number(),
    orderedQty: z.number().nullable(),
    receivedQty: z.number().nullable(),
    invoicedPrice: z.number(),
    orderedPrice: z.number().nullable(),
    issues: z.array(z.string()),
  })),
  invoiceTotal: z.number(),
  expectedTotal: z.number(),
  problems: z.array(z.string()),
  matched: z.boolean(),
})
export type MatchResult = z.infer<typeof MatchResult>
