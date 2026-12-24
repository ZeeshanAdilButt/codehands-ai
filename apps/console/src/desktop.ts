import { randomBytes } from 'node:crypto'
import type { Context, MiddlewareHandler } from 'hono'
import { Hono } from 'hono'
import { safeEqual } from '@ap/services'
import type { ConsoleContext } from './context.ts'

/**
 * Desktop mode: the console runs inside the Code Hands AI desktop app for one person on one machine.
 * It is a separate switch, off in `pnpm start` and in any hosted deployment. Only the desktop shell turns it on, with a
 * secret it makes for each launch and keeps to itself. The shell (not the web page) trades the secret for a session and
 * puts the session cookie into its own window, so no web page, local or remote, ever sees the secret.
 */
export interface DesktopOptions {
  /** Made fresh at each launch. At least 24 characters. Never sent to a web page. */
  secret: string
  /** The port the console listens on. Requests must name exactly 127.0.0.1:port. */
  port: number
  /** Email of the owner account the shell signs in as. */
  ownerEmail: string
}

export const DESKTOP_SECRET_HEADER = 'x-jiffy-desktop-secret'

export const newDesktopSecret = () => randomBytes(32).toString('base64url')

export function desktopOrigin(port: number) {
  return `http://127.0.0.1:${port}`
}

/**
 * The checks in front of everything in desktop mode:
 *  - the Host header must be exactly 127.0.0.1:port (so "localhost", other names and a DNS rebinding page are refused);
 *  - a request that names an Origin must name our own;
 *  - a request the browser marks as coming from another site, or another port on this machine, is refused, except the
 *    way back from Google's sign-in, which opens in the person's own browser and is protected by its one-time state;
 *  - a write must say where it comes from (our Origin, or a bearer token), so a plain form post from elsewhere never works;
 *  - there is no CORS: preflight requests are refused and no Access-Control header is ever added.
 */
export function desktopGuard(o: DesktopOptions): MiddlewareHandler {
  const origin = desktopOrigin(o.port)
  const host = `127.0.0.1:${o.port}`
  const refuse = (c: Context, why: string) => c.json({ error: why }, 403)
  return async (c, next) => {
    if ((c.req.header('host') ?? '') !== host) return refuse(c, 'This console only answers at its own address.')
    if (c.req.method === 'OPTIONS') return refuse(c, 'Cross-origin requests are not allowed.')
    const from = c.req.header('origin')
    if (from && from !== origin) return refuse(c, 'Requests from other sites are refused.')
    const site = c.req.header('sec-fetch-site')
    const fromGoogle = c.req.method === 'GET' && c.req.path === '/v1/oauth/google/email/callback'
    if (site && site !== 'same-origin' && site !== 'none' && !fromGoogle) return refuse(c, 'Requests from other sites are refused.')
    const safe = c.req.method === 'GET' || c.req.method === 'HEAD'
    const bearer = /^Bearer\s+\S+/i.test(c.req.header('authorization') ?? '')
    if (!safe && !from && !bearer && site !== 'same-origin' && !c.req.header(DESKTOP_SECRET_HEADER)) return refuse(c, 'This request does not say where it comes from.')
    await next()
  }
}

/** `POST /desktop/session`: the shell shows the launch secret and gets a session for the owner. Nothing else uses it. */
export function desktopRoutes(c: ConsoleContext, o: DesktopOptions) {
  const app = new Hono()
  let failures = 0
  app.post('/session', async (ctx) => {
    const given = ctx.req.header(DESKTOP_SECRET_HEADER) ?? ''
    if (failures >= 20 || !given || !safeEqual(given, o.secret)) {
      failures++
      return ctx.json({ error: 'wrong launch secret' }, 403)
    }
    const u = await c.p.accounts.userByEmail(o.ownerEmail)
    if (!u) return ctx.json({ error: 'the owner account is missing' }, 409)
    const s = await c.p.accounts.startSessionFor(u.id, 'desktop', { ip: '127.0.0.1', userAgent: 'Code Hands AI desktop shell' })
    return ctx.json({ token: s.token, expiresAt: s.expiresAt })
  })
  return app
}
