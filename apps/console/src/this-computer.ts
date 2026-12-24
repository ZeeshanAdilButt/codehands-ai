import { getConnInfo } from '@hono/node-server/conninfo'
import type { Context } from 'hono'

const LOOPBACK = /^(127(\.\d{1,3}){3}|::1|::ffff:127(\.\d{1,3}){3})$/i
/** What a proxy adds. Behind one, a visitor from elsewhere arrives over the loopback address too. */
const PROXIED = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'via']

/**
 * Whether the request comes from the computer the console runs on, by the address of the connection itself: the Host
 * header is written by the caller. Without a connection to look at, the answer is no.
 */
export function fromThisComputer(ctx: Context<any>): boolean {
  if (PROXIED.some((h) => ctx.req.header(h) !== undefined)) return false
  try {
    return LOOPBACK.test(getConnInfo(ctx).remote.address ?? '')
  } catch {
    return false
  }
}
