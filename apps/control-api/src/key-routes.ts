import type { Hono } from 'hono'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

/** Keys for other products: make, list, revoke. */
export function mountKeys<E extends { Variables: { tenant: string; role: string; actor: string } }>(_app: Hono<E>, _p: Platform, _k: Pick<RouteKit<E>, 't' | 'json'>): void {}
