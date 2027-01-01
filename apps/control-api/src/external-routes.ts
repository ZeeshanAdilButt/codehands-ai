import type { Hono } from 'hono'
import type { Platform } from './platform.ts'
import type { RouteKit } from './quality-routes.ts'

/** What another product calls with a key. All under /v1/x. */
export function mountExternal<E extends { Variables: { tenant: string; role: string; actor: string } }>(_app: Hono<E>, _p: Platform, _k: Pick<RouteKit<E>, 't' | 'json'>): void {}
