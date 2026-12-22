// Shape: OrderLine
// Written by Code Hands AI from the interview. Regenerating leaves this file alone if you have edited it.

import { z } from 'zod'

/** One line of an order */
export const OrderLine = z.object({
  sku: z.string().optional(),
  qty: z.number(),
})
export type OrderLine = z.infer<typeof OrderLine>
