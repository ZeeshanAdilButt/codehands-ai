import {
  BadRequestError, bundleTables, isStandInModel, modelSpecSchema, modelsInSpec, NotFoundError, packageHash, PACKAGE_FORMAT, PACKAGE_VERSION, TABLES_FILE,
  type ComponentDef, type WorkflowPackage,
} from '@ap/core'
import type { Platform } from './platform.ts'

type Config = Record<string, unknown>
const TABLE_TOOLS = ['table-insert', 'table-find', 'table-update', 'table-claim']
const sorted = (s: Iterable<string>) => [...new Set(s)].sort()

/** Every text and number inside a value, with the names of the fields above it. YAML reads `password: 12345678` as a number. */
function* leaves(v: unknown, path: string[] = []): Generator<{ path: string[]; text: string }> {
  if (typeof v === 'string' || typeof v === 'number') yield { path, text: String(v) }
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) yield* leaves(x, Array.isArray(v) ? path : [...path, k])
}

/** Model names in a box's settings: any field called `model` or `models`, or ending so, at any depth. */
function modelNames(v: unknown, isModel = false): string[] {
  if (isModel) {
    const spec = modelSpecSchema.safeParse(v)
    if (spec.success) return modelsInSpec(spec.data)
  }
  if (!v || typeof v !== 'object') return []
  return Object.entries(v).flatMap(([k, x]) => modelNames(x, isModel || /models?$/i.test(k)))
}

// ---- What must never leave: found by the name of a setting, by the shape of a text, and by comparing with the vault ----
const SECRET_NAME = /^(smtp|db|user)?pass$|(password|passwd|passphrase|pwd|secret|token|apikey|authorization|cookie|credentials?|(private|access|auth|signing)key)$/
const secretName = (k: string) => SECRET_NAME.test(k.toLowerCase().replace(/[^a-z0-9]/g, ''))
const SECRET_TEXT = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[abeprs]-|ya29\.|AIza|AKIA)[\w.-]{8,}/,
  /\beyJ[\w-]{8,}\.[\w-]+\.[\w-]+/,
  /\bBearer\s+[\w.~+/-]{16,}/i,
  /\b[a-z][\w+.-]*:\/\/[^\s/:@'"`]*:[^\s/@'"`$]+@/i, // a password inside an address
  /hooks\.slack\.com\/services\/\w/,
]
// `apiKey: "abc12345"` in code, prompts and yaml. Only quoted values, so `token = next()` in code is left alone.
const ASSIGNED = /([\w.-]+)["']?\s*[:=]\s*(["'`])([^"'`\s]{8,})\2/g
const looksSecret = (text: string) => SECRET_TEXT.some((r) => r.test(text)) || [...text.matchAll(ASSIGNED)].some((m) => secretName(m[1]) && !m[3].startsWith('$.'))

/** The saved secrets of a workspace, whole and (for a sign-in kept as JSON) each secret part of it. */
async function savedSecrets(p: Platform, tenant: string): Promise<string[]> {
  const rows = await p.root.forTenant(tenant).query('select secret_ref from connections where secret_ref is not null union select secret_ref from mcp_sources where secret_ref is not null')
  const out: string[] = []
  for (const r of rows) {
    const value = await p.vault.get(r.secret_ref)
    if (!value) continue
    out.push(value)
    try {
      for (const l of leaves(JSON.parse(value))) if (l.path.some(secretName)) out.push(l.text)
    } catch {
      /* a plain token */
    }
  }
  return out.filter((s) => s.length >= 6) // a shorter one would match ordinary words
}

async function refuseSecrets(p: Platform, tenant: string, pkg: Omit<WorkflowPackage, 'hash'>) {
  const saved = await savedSecrets(p, tenant)
  const found: string[] = []
  const check = (where: string, text: string, byName = false) => {
    if (byName || looksSecret(text) || saved.some((s) => text.includes(s))) found.push(where)
  }
  const settings = (box: string, v: unknown) => {
    for (const { path, text } of leaves(v)) check(`box "${box}", setting "${path.join('.')}"`, text, text !== '' && !text.startsWith('$.') && path.some(secretName))
  }
  check('the description of the workflow', pkg.ir.description ?? '')
  for (const [id, n] of Object.entries(pkg.ir.nodes)) {
    check(`the label of box "${id}"`, n.label ?? '')
    settings(id, n.config)
    settings(id, n.in)
  }
  for (const [id, config] of Object.entries(pkg.nodeConfig)) settings(id, config)
  for (const [key, text] of Object.entries(pkg.prompts)) check(`prompt "${key}"`, text)
  for (const [file, text] of Object.entries(pkg.code?.files ?? {})) check(`file ${file}`, text)
  // names of boxes, prompts and connections too
  if (!found.length) check('the names in the workflow', [...leaves(pkg)].map((l) => [...l.path, l.text].join('\n')).join('\n'))
  // the places are named, never the values: this message ends up in terminals and logs
  if (found.length) throw new BadRequestError(`The export stopped, nothing was written. These look like they hold a secret: ${sorted(found).join('; ')}. Keep secrets in a connection, deploy the workflow again, then export the new deployment.`)
}

/**
 * Turns one deployment into a package. Everything comes from the deployment itself, never from the client folder, so
 * the same deployment always gives the same package. Stops when something looks like a secret.
 */
export async function exportWorkflow(p: Platform, o: { tenant: string; workflow: string; deployment?: string; label?: string }): Promise<{ deployment: string; pkg: WorkflowPackage }> {
  const s = p.services
  const tenants = (await s.admin.tenants()).map((t) => t.id as string)
  if (!tenants.includes(o.tenant)) throw new NotFoundError(`There is no workspace "${o.tenant}". Workspaces: ${tenants.join(', ') || 'none'}.`)
  const labels = await s.deployments.labels(o.tenant, o.workflow)
  const label = o.label ?? 'live'
  const id = o.deployment ?? labels[label]?.bundleId
  if (!id) {
    const others = Object.keys(labels)
    if (others.length) throw new NotFoundError(`"${o.workflow}" has no ${label} deployment. Choose one with --label (${others.join(', ')}) or --deployment ID.`)
    const names = sorted((await s.deployments.list(o.tenant)).map((b) => b.workflow))
    throw new NotFoundError(`"${o.workflow}" has no deployments in "${o.tenant}". Deployed workflows: ${names.join(', ') || 'none'}.`)
  }
  const b = await s.deployments.get(o.tenant, id)
  if (!b || b.workflow !== o.workflow) throw new NotFoundError(`"${o.workflow}" has no deployment ${id}.`)

  // throws when code is missing, does not match its hash or does not load
  const registry = await p.engineDeps.componentsFor!(o.tenant, b)
  const unknown = sorted(Object.values(b.ir.nodes).map((n) => n.use).filter((u) => !registry.has(u)))
  if (unknown.length) throw new BadRequestError(`This deployment does not hold the code of ${unknown.join(', ')}. Deploy the workflow again, then export it.`)

  const boxes = Object.entries(b.ir.nodes).map(([id, n]) => {
    const def = registry.get(n.use) as ComponentDef
    const given: Config = { ...n.config, ...b.tuning.nodeConfig[id] }
    const read = def.config.safeParse(given)
    // with the defaults of the component, such as the name of its prompt; settings it does not list are kept too
    return { def, config: { ...given, ...(read.success ? (read.data as Config) : {}) } }
  })
  const source = Object.values(b.code?.files ?? {}).join('\n')
  const inCode = (name: string) => ["'", '"', '`'].some((q) => source.includes(q + name + q))

  // a deployment pins the prompts of the whole workspace; only this workflow's own go along
  const asked = new Set(boxes.flatMap(({ def, config }) => [...(def.prompts ?? []), ...[...leaves(config)].map((l) => l.text)]))
  const pinned = Object.entries(b.tuning.prompts).filter(([key]) => asked.has(key) || inCode(key))
  const db = p.root.forTenant(o.tenant)
  const texts = new Map((await db.query('select id, text from prompt_versions where id = any($1::text[])', [pinned.map(([, v]) => v)])).map((r) => [r.id as string, r.text as string]))
  const lost = pinned.filter(([, v]) => !texts.has(v)).map(([key]) => key)
  // such a prompt was written after this deployment: a run uses whatever is live, so there is no fixed text to export
  const later = (await db.query('select key from prompts')).map((r) => r.key as string).filter((k) => !(k in b.tuning.prompts) && (asked.has(k) || inCode(k)))
  if (lost.length || later.length) throw new BadRequestError(`This deployment has no fixed version of the prompt ${sorted([...lost, ...later]).join(', ')}. Deploy the workflow again, then export it.`)

  const known = (await s.connections.list(o.tenant)).map((c) => c.name)
  const connections = boxes.flatMap(({ def, config }) =>
    (def.connections ?? []).flatMap((c) => {
      if (c === '*') return [config.connection, ...known.filter((k) => inCode(k) || [...leaves(config)].some((l) => l.text === k))]
      return [c.startsWith('config.') ? config[c.slice(7)] : c]
    }).filter((c): c is string => typeof c === 'string' && c !== ''),
  )

  const tables = bundleTables(b.code)
  const usesTables = boxes.some(({ def, config }) => TABLE_TOOLS.some((t) => def.tools?.includes(t) || [...leaves(config)].some((l) => l.text === t)))
  if (usesTables && !tables) throw new BadRequestError(`This workflow uses data tables, but its deployment does not hold ${TABLES_FILE}. Deploy the workflow again, then export it.`)

  const named = boxes.flatMap((x) => modelNames(x.config))
  const runWith = named.some(isStandInModel) ? b.tuning.runWith : undefined
  const pkg = {
    format: PACKAGE_FORMAT, formatVersion: runWith ? PACKAGE_VERSION : 1, workflow: b.workflow, ir: b.ir, nodeConfig: b.tuning.nodeConfig,
    prompts: Object.fromEntries(pinned.map(([key, v]) => [key, texts.get(v)!] as const).sort(([x], [y]) => (x < y ? -1 : 1))),
    ...(runWith ? { runWith } : {}),
    code: b.code ?? null,
    needs: {
      connections: sorted(connections),
      models: sorted([...named, ...(runWith ? [runWith] : [])]),
      tables: sorted((tables ?? []).map((t) => t.name)),
    },
  } satisfies Omit<WorkflowPackage, 'hash'>
  await refuseSecrets(p, o.tenant, pkg)
  return { deployment: b.id, pkg: { ...pkg, hash: packageHash(pkg) } }
}
