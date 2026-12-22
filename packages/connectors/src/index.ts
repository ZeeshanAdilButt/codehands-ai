export * from './fetch.ts'
export * from './auth.ts'
export * from './rest.ts'
export * from './sql.ts'
export * from './migrations.ts'
export * from './email/mime.ts'
export * from './email/gmail.ts'
export * from './email/imap.ts'
export * from './systems/hubspot.ts'
export * from './systems/odoo.ts'
export * from './systems/business-central.ts'
export * from './mcp.ts'
export * from './humans/core.ts'
export * from './humans/channels.ts'

import type { Http, Database } from '@ap/ports'
import { restDriver } from './rest.ts'
import { sqlDriver } from './sql.ts'
import { gmailDriver } from './email/gmail.ts'
import { smtpDriver } from './email/imap.ts'
import { hubspotDriver } from './systems/hubspot.ts'
import { odooDriver } from './systems/odoo.ts'
import { businessCentralDriver } from './systems/business-central.ts'
import { parseSecret, type Deps, type DriverContext } from './fetch.ts'
import { createRestHttp } from './rest.ts'

const tokenOf = (secret: string | undefined, what: string): string => {
  const s = parseSecret(secret)
  const t = typeof s === 'string' ? s : s?.token
  if (!t) throw new Error(`${what} connection needs the access token as its secret`)
  return t
}

/** Kind `slack`. Secret: the bot token. Also what `SlackChannel` uses to post review questions. */
export function slackDriver(deps: Deps = {}) {
  return async ({ secret }: DriverContext): Promise<Http> => createRestHttp({ ...deps, baseUrl: 'https://slack.com/api', auth: { type: 'bearer', token: tokenOf(secret, 'slack') }, userAgent: 'CodeHandsAI/0.1' })
}

/** Kind `whatsapp`. settings: { phoneNumberId, apiVersion? }. Secret: the Meta access token. */
export function whatsappDriver(deps: Deps = {}) {
  return async ({ settings, secret }: DriverContext): Promise<Http> => {
    if (!settings.phoneNumberId) throw new Error('whatsapp connection needs settings.phoneNumberId')
    return createRestHttp({ ...deps, baseUrl: `https://graph.facebook.com/${settings.apiVersion ?? 'v21.0'}`, auth: { type: 'bearer', token: tokenOf(secret, 'whatsapp') }, userAgent: 'CodeHandsAI/0.1' })
  }
}

/**
 * Drivers for the connection factory, by connection kind. The app merges these into its own `Drivers`
 * (`services/src/connections.ts`), so a connection row of kind `hubspot` or `mysql` just works.
 */
export function connectorDrivers(deps: Deps = {}): {
  database: Record<string, (c: DriverContext) => Promise<Database>>
  http: Record<string, (c: DriverContext) => Promise<Http>>
} {
  return {
    database: {
      'sql-postgres': sqlDriver('postgres'),
      mysql: sqlDriver('mysql'),
      mssql: sqlDriver('mssql'),
    },
    http: {
      rest: restDriver(deps),
      gmail: gmailDriver(deps),
      smtp: smtpDriver(),
      hubspot: hubspotDriver(deps),
      odoo: odooDriver(deps),
      'business-central': businessCentralDriver(deps),
      slack: slackDriver(deps),
      whatsapp: whatsappDriver(deps),
    },
  }
}
