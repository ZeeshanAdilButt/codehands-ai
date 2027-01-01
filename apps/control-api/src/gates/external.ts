import type { Gate } from '../permissions.ts'

/** The routes another product calls with a key, all under /v1/x. */
export const EXTERNAL_GATES: Record<string, Gate> = {}
