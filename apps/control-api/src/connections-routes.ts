import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { BadRequestError, NotFoundError } from '@ap/core'
import type { WritableVault } from '@ap/ports'
import type { Platform } from './platform.ts'
import { HttpError, type Env } from './context.ts'
import { buildSecret, kindOf, missingSettings, settingsFor } from './connector-library.ts'

// Connections with their secrets, set up on screen: the same calls on the owner's computer and on a server.
// The secret goes browser -> this server -> the encrypted vault file. Nothing here answers with a secret, ever:
// the answers carry the name it is stored under and whether it is set.

const Parts = z.record(z.string(), z.string().max(8000))
const CName = /^[a-z][a-z0-9-]{0,39}$/
const Environment = z.enum(['live', 'staging']).default('live')
const SetupBody = z.object({ env: Environment, kind: z.string(), values: Parts.default({}), secret: Parts.optional(), readOnly: z.boolean().default(true), envRef: z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/).optional() })
const SecretBody = z.object({ env: Environment, secret: Parts })

const vaultRef = (tenant: string, name: string, env: string) => `ws/${tenant}/${name}/${env}`
const existing = async (p: Platform, tenant: string, name: string, env: string) => (await p.services.connections.list(tenant)).find((x) => x.name === name && x.env === env)

function store(p: Platform): WritableVault {
  const v = p.vault as Partial<WritableVault>
  if (typeof v.set !== 'function') throw new BadRequestError('This server cannot store secrets. Set JIFFY_VAULT_KEY on the server (docs/deploy.md), or put the secret in an environment variable and give its name.')
  return v as WritableVault
}

const secretFor = (kind: string, values: Record<string, string | undefined>, parts: Record<string, string>) => {
  try {
    return buildSecret(kind, values, parts)
  } catch (e) {
    throw new BadRequestError((e as Error).message)
  }
}

/** Where the secret of these settings is sent: the kind of system, and the addresses it is given to. */
const sentTo = (kind: string, settings: any) => JSON.stringify([kind, ...[settings?.baseUrl, settings?.auth?.tokenUrl].map((u) => (u && URL.canParse(u) ? new URL(u).origin : (u ?? ''))), settings?.host ?? ''])

/** Saves a connection from the form's flat values, with the typed secret when there is one. */
export async function saveConnection(p: Platform, tenant: string, name: string, raw: unknown) {
  if (!CName.test(name)) throw new BadRequestError('The name is lower case letters, digits and dashes, starting with a letter.')
  const b = SetupBody.parse(raw)
  const k = kindOf(b.kind)
  if (!k) throw new BadRequestError(`There is no connector kind called ${b.kind}.`)
  const missing = missingSettings(b.kind, b.values)
  if (missing.length) throw new BadRequestError(`Fill in: ${missing.join(', ')}.`)
  const before = await existing(p, tenant, name, b.env)
  const settings = settingsFor(b.kind, b.values) as Record<string, any>
  const typed = !!b.secret && Object.values(b.secret).some((v) => v.trim())
  // a saved secret was given for one system: a new address must not receive it just because the form was saved again
  if (!typed && !b.envRef && before?.secretRef && sentTo(before.kind, before.settings) !== sentTo(b.kind, settings) && (await p.vault.get(before.secretRef))) {
    throw new BadRequestError(`The address of "${name}" changed, and its saved secret belongs to the old one. Type the secret again.`)
  }
  let secretRef = before?.secretRef ?? undefined
  if (b.envRef) secretRef = b.envRef
  if (typed && b.secret) {
    const value = secretFor(b.kind, b.values, b.secret)
    secretRef = vaultRef(tenant, name, b.env)
    await store(p).set(secretRef, value)
  }
  await p.services.connections.upsert(tenant, { name, env: b.env, kind: b.kind, settings, readOnly: k.canWrite ? b.readOnly : true, ...(secretRef ? { secretRef } : {}) })
  return { ok: true, name, env: b.env, secretRef: secretRef ?? null, secretStored: !!secretRef && !!(await p.vault.get(secretRef)) }
}

export async function replaceConnectionSecret(p: Platform, tenant: string, name: string, raw: unknown) {
  const b = SecretBody.parse(raw)
  const row = await existing(p, tenant, name, b.env)
  if (!row) throw new NotFoundError(`There is no connection called ${name} for ${b.env}.`)
  const value = secretFor(row.kind, { authType: (row.settings as any)?.auth?.type }, b.secret)
  const ref = vaultRef(tenant, name, b.env)
  await store(p).set(ref, value)
  await p.services.connections.upsert(tenant, { ...row, secretRef: ref })
  return { ok: true, secretRef: ref, secretStored: true }
}

export async function removeConnectionSecret(p: Platform, tenant: string, name: string, rawEnv: string | undefined) {
  const env = Environment.parse(rawEnv ?? undefined)
  const row = await existing(p, tenant, name, env)
  if (!row) throw new NotFoundError(`There is no connection called ${name} for ${env}.`)
  const removed = row.secretRef?.startsWith(`ws/${tenant}/`) ? await store(p).delete(row.secretRef) : false
  return { ok: true, removed }
}

/** The live workflow that uses this, if one does: named in a box's own settings (`text`) or by the box's code. */
async function liveUser(p: Platform, tenant: string, text: string, byCode: (box: { connections?: string[]; tools?: string[] }) => boolean): Promise<string | undefined> {
  const live = await p.root.forTenant(tenant).query<{ workflow: string; bundle_id: string }>(`select workflow, bundle_id from bundle_labels where label in ('live', 'canary')`)
  for (const l of live) {
    const b = await p.services.deployments.get(tenant, l.bundle_id)
    if (!b) continue
    const boxes = await p.componentsOf(tenant, b)
    if (JSON.stringify([b.ir, b.tuning]).includes(text) || Object.values(b.ir.nodes).some((n) => byCode(boxes.get(n.use) ?? {}))) return l.workflow
  }
  return undefined
}

const audit = (p: Platform, tenant: string, actor: string, action: string, target: string) =>
  p.root.forTenant(tenant).query('insert into audit_log (tenant_id, actor, action, target) values ($1,$2,$3,$4)', [tenant, actor, action, target])

/** Removes a saved connection and the secret typed for it, so the same name saved again starts empty. */
export async function removeConnection(p: Platform, tenant: string, name: string, rawEnv: string | undefined, actor: string) {
  const env = Environment.parse(rawEnv ?? undefined)
  const row = await existing(p, tenant, name, env)
  if (!row) throw new NotFoundError(`There is no connection called ${name} for ${env}.`)
  const user = env === 'live' ? await liveUser(p, tenant, JSON.stringify(name), (box) => !!box.connections?.includes(name)) : undefined
  if (user) throw new HttpError(409, `The live workflow ${user} uses the connection ${name}, so it cannot be removed.`)
  if (row.secretRef === vaultRef(tenant, name, env)) await (p.vault as Partial<WritableVault>).delete?.(row.secretRef)
  await p.root.forTenant(tenant).query('delete from connections where name = $1 and env = $2', [name, env])
  await audit(p, tenant, actor, 'connection.removed', `${name}/${env}`)
  return { ok: true }
}

/** Gmail is signed in to once for a workspace. The sign-in goes when no email trigger, live workflow or other source uses it. */
async function removeUnusedMailSignIn(p: Platform, tenant: string) {
  const [mail, others] = [await p.services.mcp.getSource(tenant, 'email'), await p.services.mcp.listSources(tenant)]
  if (mail?.kind !== 'gmail' || others.some((s) => s.name !== 'email' && s.secretRef === mail.secretRef)) return
  if ((await p.services.ingress.sources(tenant)).some((s) => s.kind === 'email')) return
  const tool = 'mcp.email.'
  if (await liveUser(p, tenant, tool, (box) => !!box.tools?.some((t) => t.startsWith(tool)))) return
  await p.services.mcp.removeSource(tenant, 'email')
}

/** Removes a trigger with its token, signing secret and unused Gmail sign-in. One that starts a live workflow has to be paused first. */
export async function removeSource(p: Platform, tenant: string, name: string, actor: string) {
  const row = (await p.services.ingress.sources(tenant)).find((x) => x.name === name)
  if (!row) throw new NotFoundError(`no ingress source "${name}"`)
  if (row.enabled && (await p.services.deployments.labels(tenant, row.workflow as string)).live) throw new HttpError(409, `This trigger starts the live workflow ${row.workflow}. Pause it first, then remove it.`)
  await (p.vault as Partial<WritableVault>).delete?.(`slack-signing:${tenant}:${name}`)
  await p.root.forTenant(tenant).query('delete from ingress_sources where name = $1', [name])
  if (row.kind === 'email') await removeUnusedMailSignIn(p, tenant)
  await audit(p, tenant, actor, 'source.removed', name)
  return { ok: true }
}

const local = (host: string) => /^(localhost|127\.|\[::1\])/i.test(host) || host.endsWith('.localhost')

/** What this installation can do, so that a screen offers only that, and says why not otherwise. */
export function features(p: Platform) {
  const storeSecrets = typeof (p.vault as Partial<WritableVault>).set === 'function'
  const noStore = 'This server cannot store secrets. Set JIFFY_VAULT_KEY on the server.'
  const address = new URL(p.publicUrl)
  const reachable = address.protocol === 'https:' && !local(address.hostname)
  const google = p.oauth.enabled().includes('google')
  const answer = (reason: string | undefined) => (reason ? { available: false, reason } : { available: true })
  return {
    storeSecrets,
    gmail: answer(!google ? 'Set AP_GOOGLE_CLIENT_ID and AP_GOOGLE_CLIENT_SECRET first (docs/connectors.md).' : !storeSecrets ? noStore : undefined),
    slackEvents: answer(!reachable ? 'Slack can only reach an https address that is not this computer.' : !storeSecrets ? noStore : undefined),
  }
}

export function mountConnectionSetup(app: Hono<Env>, p: Platform, h: { t: (c: Context<Env>) => string; builder: boolean }) {
  const body = (c: Context<Env>) => c.req.json().catch(() => ({}))
  // builder: whether the console's own routes (/api) are mounted here; a hosted server has none, and screens ask before calling them
  app.get('/v1/features', (c) => c.json({ ...features(p), builder: h.builder }))
  app.get('/v1/vault', async (c) => {
    const v = p.vault as Partial<WritableVault> & { error?: string }
    const writable = typeof v.set === 'function'
    const tenant = h.t(c)
    // only this workspace's names are counted, so one workspace learns nothing about another's
    const mine = [`ws/${tenant}/`, `mcp:${tenant}:`, `slack-signing:${tenant}:`]
    const stored = writable ? ((await v.names?.()) ?? []).filter((n) => mine.some((x) => n.startsWith(x))).length : 0
    return c.json({ writable, ok: !v.error, error: v.error ?? null, stored })
  })
  app.put('/v1/connections/:name/setup', async (c) => c.json(await saveConnection(p, h.t(c), c.req.param('name'), await body(c))))
  app.put('/v1/connections/:name/secret', async (c) => c.json(await replaceConnectionSecret(p, h.t(c), c.req.param('name'), await body(c))))
  app.delete('/v1/connections/:name/secret', async (c) => c.json(await removeConnectionSecret(p, h.t(c), c.req.param('name'), c.req.query('env'))))
  app.delete('/v1/connections/:name', async (c) => c.json(await removeConnection(p, h.t(c), c.req.param('name'), c.req.query('env'), c.get('actor'))))
  app.delete('/v1/sources/:name', async (c) => c.json(await removeSource(p, h.t(c), c.req.param('name'), c.get('actor'))))
}
