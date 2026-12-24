import { BadRequestError, ConflictError, NotFoundError, claimsOf, isPath, mailAddress, matchCustomer, type CustomerMessage, type CustomerRule, type CustomerRuleKind } from '@ap/core'
import { recording, redactor, type Database, type DatabaseRoot } from '@ap/ports'

/** One customer of a client. The id is a short key without personal data: runs, prompt texts and memories name it. */
export interface ClientCustomer {
  id: string
  name: string
  active: boolean
  /** For `{{customer.tone}}` in a prompt. */
  values: Record<string, string>
  match: CustomerRule[]
  /** Workflow asked for -> the workflow this customer has instead. */
  workflows: Record<string, string>
  note: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
}
export interface CustomerNumbers { runs: number; finished: number; failed: number; costUsd: number; lastRunAt: string | null }
/** `success` is over runs that ended; null when none did. */
export type CustomerListItem = ClientCustomer & CustomerNumbers & { success: number | null }

export interface CustomerInput {
  name: string
  match?: CustomerRule[]
  values?: Record<string, string>
  workflows?: Record<string, string>
  note?: string | null
}

/** How the customer of a run was found. `given`: whoever started the run named it. `unclear`: rules pointed at several. */
export interface Recognised {
  by: CustomerRuleKind | 'given' | 'unclear'
  /** The header or the field that decided. Never what stood in it. */
  place?: string
}

/** Days the numbers on the Customers screen are over. */
export const CUSTOMER_DAYS = 30
const MAX_RULES = 50
const MAX_VALUES = 50
const ID = /^[a-z0-9][a-z0-9_-]{0,59}$/
/** Anybody can have an address there, so the domain says nothing about who writes. */
const OPEN_MAIL = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'gmx.com', 'gmx.net', 'gmx.de', 'web.de', 'proton.me', 'protonmail.com', 'mail.com', 'yandex.com', 'zoho.com', 'qq.com', '163.com'])
const SECRET_HEADER = /^(?:proxy-)?authorization$|cookie|token|secret|signature|password|api-?key/i

/** A key made from a name: "Contoso Foods Ltd" becomes `contoso-foods-ltd`. */
export const customerKey = (name: string): string =>
  name.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '')

const bad = (message: string) => new BadRequestError(message)

function cleanRule(r: CustomerRule): CustomerRule {
  if (r.kind === 'address') {
    const value = mailAddress(r.value)
    if (!value) throw bad(`"${r.value}" is not a mail address`)
    return { kind: 'address', value }
  }
  if (r.kind === 'domain') {
    const value = r.value.trim().toLowerCase().replace(/^@/, '')
    if (!/^[^\s@/:.]+(?:\.[^\s@/:.]+)+$/.test(value)) throw bad(`"${r.value}" is not a mail domain. Write it like contoso.example.`)
    if (OPEN_MAIL.has(value)) throw bad(`Anybody can have an address at ${value}. Add the exact address of this customer instead.`)
    return { kind: 'domain', value }
  }
  if (r.kind === 'header') {
    const [name, value] = [r.name.trim(), r.value.trim()]
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(name)) throw bad(`"${r.name}" is not the name of a header`)
    if (SECRET_HEADER.test(name)) throw bad(`The header ${name} holds a secret, so it cannot say who a customer is.`)
    if (!value) throw bad(`Say what the header ${name} has to be.`)
    return { kind: 'header', name, value }
  }
  const path = r.path.trim().replace(/^(?!\$)/, '$.')
  if (!isPath(path) || path === '$' || path.length > 200) throw bad(`"${r.path}" does not name a field. Write it like $.order.account.`)
  const values = [...new Set(r.values.map((v) => v.trim()).filter(Boolean))]
  if (!values.length) throw bad(`Say what the field ${path} has to be.`)
  return { kind: 'field', path, values }
}

function cleanRules(rules: CustomerRule[]): CustomerRule[] {
  if (rules.length > MAX_RULES) throw bad(`A customer has at most ${MAX_RULES} rules.`)
  const seen = new Set<string>()
  return rules.map(cleanRule).filter((r) => {
    const claims = claimsOf(r)
    const fresh = claims.some((c) => !seen.has(c))
    for (const c of claims) seen.add(c)
    return fresh
  })
}

const braces = (text: string) => text.includes('{{') || text.includes('}}')
function cleanValues(values: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(values)) {
    const [name, value] = [k.trim(), v.trim()]
    if (!name && !value) continue
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) throw bad(`"${k}" cannot be the name of a value. Use letters, digits and _, starting with a letter.`)
    if (name === 'name') throw bad('"name" is the name of the customer. Change it above.')
    if (Object.hasOwn(out, name)) throw bad(`There are two values named "${name}".`)
    // a value is put into the prompt before the box fills in its own, so it must not bring places of its own
    if (braces(value)) throw bad(`The value of "${name}" cannot contain {{ or }}.`)
    if (redactor().json({ [name]: value }).includes('[REDACTED_SECRET]')) throw bad(`"${name}" looks like a password or a key. A value goes to the model, so it cannot be a secret.`)
    if (value.length > 4000) throw bad(`The value of "${name}" is longer than 4,000 characters.`)
    if (value) out[name] = value
  }
  if (Object.keys(out).length > MAX_VALUES) throw bad(`A customer has at most ${MAX_VALUES} values.`)
  return out
}

function cleanName(name: string): string {
  const n = name.trim()
  if (!n) throw bad('Give the customer a name.')
  if (n.length > 120) throw bad('The name is longer than 120 characters.')
  if (braces(n)) throw bad('The name cannot contain {{ or }}.')
  return n
}

const toCustomer = (r: any): ClientCustomer => ({
  id: r.id, name: r.name, active: r.active, values: r.vars, match: r.match, workflows: r.workflows, note: r.note, createdBy: r.created_by,
  createdAt: new Date(r.created_at).toISOString(), updatedAt: new Date(r.updated_at).toISOString(),
})

/** A raw mail or a JSON payload somebody pasted, as the message it would arrive as. */
export function sampleMessage(text: string): CustomerMessage {
  const t = text.trim()
  if (/^[[{]/.test(t)) {
    let v: any
    try {
      v = JSON.parse(t)
    } catch (e) {
      throw bad(`This is not valid JSON: ${(e as Error).message}`)
    }
    const wrapped = v && typeof v.headers === 'object' && v.headers !== null && 'body' in v
    return wrapped ? { headers: v.headers, payload: v.body } : { payload: v }
  }
  const [head = '', ...rest] = t.split(/\r?\n\r?\n/)
  // a long header goes on in the next line, which starts with a space
  const fields = new Map(head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/).flatMap((l) => {
    const m = /^([A-Za-z-]+):\s*(.*)$/.exec(l)
    return m ? [[m[1]!.toLowerCase(), m[2]!] as const] : []
  }))
  const from = fields.get('from') ?? (mailAddress(t) ? t : undefined)
  if (!from) throw bad('Paste an email with its "From:" line, one mail address, or the JSON of a request.')
  // the headers of a mail are not looked at when a real one comes in, so not here either
  return { payload: { from, to: fields.get('to') ?? '', subject: fields.get('subject') ?? '', body: rest.join('\n\n') } }
}

/** The customers of a client: who they are, how a message is recognised as theirs, their values and their own workflows. */
export class CustomerService {
  constructor(private root: DatabaseRoot) {}

  /** Everybody with their live runs of the last 30 days, and the names that runs or prompt texts use without a customer behind them. */
  async list(tenantId: string): Promise<{ days: number; customers: CustomerListItem[]; unlisted: { id: string; runs: number; texts: number }[] }> {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query('select * from client_customers order by active desc, lower(name), id')
    const numbers = await this.numbers(db)
    const texts = await db.query('select customer, count(distinct key)::int as n from prompt_layers where active or draft group by customer')
    const known = new Set(rows.map((r) => r.id as string))
    const loose = [...new Set([...numbers.keys(), ...texts.map((t) => t.customer as string)])].filter((id) => !known.has(id)).sort()
    return {
      days: CUSTOMER_DAYS,
      customers: rows.map((r) => withNumbers(toCustomer(r), numbers.get(r.id))),
      unlisted: loose.map((id) => ({ id, runs: numbers.get(id)?.runs ?? 0, texts: texts.find((t) => t.customer === id)?.n ?? 0 })),
    }
  }

  async get(tenantId: string, id: string): Promise<CustomerListItem> {
    const db = this.root.forTenant(tenantId)
    const [r] = await db.query('select * from client_customers where id = $1', [id])
    if (!r) throw new NotFoundError(`there is no customer "${id}"`)
    return withNumbers(toCustomer(r), (await this.numbers(db, id)).get(id))
  }

  private async numbers(db: Database, id?: string): Promise<Map<string, CustomerNumbers>> {
    const rows = await db.query(
      `select customer, count(*)::int as runs, count(*) filter (where status = 'finished')::int as finished, count(*) filter (where status = 'failed')::int as failed,
              coalesce(sum(cost_usd), 0)::float as cost, max(created_at) as last
       from runs where customer is not null and mode = 'live' and created_at > now() - interval '${CUSTOMER_DAYS} days' and ($1::text is null or customer = $1) group by customer`,
      [id ?? null],
    )
    return new Map(rows.map((r) => [r.customer as string, { runs: r.runs, finished: r.finished, failed: r.failed, costUsd: r.cost, lastRunAt: new Date(r.last).toISOString() }]))
  }

  /** Two people who save at once must not both get the same mail domain: one change at a time per workspace. */
  private change<T>(tenantId: string, fn: (tx: Database) => Promise<T>): Promise<T> {
    return this.root.forTenant(tenantId).transaction(async (tx) => {
      await tx.query('select pg_advisory_xact_lock(hashtext($1))', [`client-customers:${tenantId}`])
      return fn(tx)
    })
  }

  async create(tenantId: string, c: CustomerInput & { id?: string }, by: string): Promise<ClientCustomer> {
    const name = cleanName(c.name)
    const match = cleanRules(c.match ?? [])
    const values = cleanValues(c.values ?? {})
    return this.change(tenantId, async (tx) => {
      const id = await this.newId(tx, tenantId, name, c.id)
      await this.noClash(tx, id, match)
      const workflows = await this.checkWorkflows(tx, c.workflows ?? {})
      const [r] = await tx.query(
        `insert into client_customers (tenant_id, id, name, vars, match, workflows, note, created_by) values ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb,$7,$8) returning *`,
        [tenantId, id, name, JSON.stringify(values), JSON.stringify(match), JSON.stringify(workflows), c.note?.trim() || null, by],
      )
      await this.audit(tx, tenantId, by, 'customer.created', id)
      return toCustomer(r)
    })
  }

  private async newId(tx: Database, tenantId: string, name: string, asked?: string): Promise<string> {
    const taken = async (id: string) => (await tx.query('select 1 from client_customers where id = $1', [id])).length > 0
    if (asked === undefined) {
      const base = customerKey(name) || 'customer'
      for (let n = 1; ; n++) {
        const id = n === 1 ? base : `${base}-${n}`
        // a name that runs or texts already use belongs to somebody: it is taken over on purpose, never by accident
        if (!(await taken(id)) && !(await this.inUse(tx, id))) return this.withoutPersonalData(tx, tenantId, id)
      }
    }
    const id = asked.trim()
    if (await taken(id)) throw new ConflictError(`There is already a customer with the key "${id}".`)
    // a name callers have used until now may look any way they liked, and must stay as it is to be found again
    if (!ID.test(id) && !(await this.inUse(tx, id))) throw bad(`"${id}" cannot be a key. Use small letters, digits, - and _, for example ${customerKey(id) || 'contoso'}.`)
    return this.withoutPersonalData(tx, tenantId, id)
  }

  private async inUse(tx: Database, id: string): Promise<boolean> {
    return (await tx.query('select 1 where exists (select 1 from runs where customer = $1) or exists (select 1 from prompt_layers where customer = $1)', [id])).length > 0
  }

  /** The key is written on every run, where personal data is hidden: a key that would be hidden finds nobody again. */
  private async withoutPersonalData(tx: Database, tenantId: string, id: string): Promise<string> {
    if (id.includes('@') || (await recording(tx, tenantId)).text(id) !== id) throw bad(`"${id}" holds personal data, so it cannot be the key of a customer. Use a short name.`)
    return id
  }

  async update(tenantId: string, id: string, c: Partial<CustomerInput>, by: string): Promise<ClientCustomer> {
    const name = c.name === undefined ? undefined : cleanName(c.name)
    const match = c.match && cleanRules(c.match)
    const values = c.values && cleanValues(c.values)
    return this.change(tenantId, async (tx) => {
      const [was] = await tx.query('select * from client_customers where id = $1', [id])
      if (!was) throw new NotFoundError(`there is no customer "${id}"`)
      if (match && was.active) await this.noClash(tx, id, match)
      const workflows = c.workflows && (await this.checkWorkflows(tx, c.workflows, was.workflows))
      const [r] = await tx.query(
        `update client_customers set name = coalesce($2, name), match = coalesce($3::jsonb, match), vars = coalesce($4::jsonb, vars), workflows = coalesce($5::jsonb, workflows),
           note = case when $6 then $7 else note end, updated_at = now() where id = $1 returning *`,
        [id, name ?? null, match ? JSON.stringify(match) : null, values ? JSON.stringify(values) : null, workflows ? JSON.stringify(workflows) : null, c.note !== undefined, c.note?.trim() || null],
      )
      // what was changed, not to what: rules and values may hold addresses and names
      await this.audit(tx, tenantId, by, 'customer.changed', id, { fields: Object.keys(c).filter((k) => c[k as keyof CustomerInput] !== undefined) })
      return toCustomer(r)
    })
  }

  /** An archived customer is recognised by nothing and has no workflow of their own. Their texts, values and runs stay. */
  async setActive(tenantId: string, id: string, active: boolean, by: string): Promise<ClientCustomer> {
    return this.change(tenantId, async (tx) => {
      const [was] = await tx.query('select * from client_customers where id = $1', [id])
      if (!was) throw new NotFoundError(`there is no customer "${id}"`)
      if (active && !was.active) await this.noClash(tx, id, was.match)
      const [r] = await tx.query('update client_customers set active = $2, updated_at = now() where id = $1 returning *', [id, active])
      if (was.active !== active) await this.audit(tx, tenantId, by, active ? 'customer.restored' : 'customer.archived', id)
      return toCustomer(r)
    })
  }

  private async noClash(tx: Database, id: string, match: CustomerRule[]): Promise<void> {
    const mine = new Set(match.flatMap(claimsOf))
    if (!mine.size) return
    for (const o of await tx.query('select name, match from client_customers where active and id <> $1 order by name', [id])) {
      const both = (o.match as CustomerRule[]).flatMap(claimsOf).find((c) => mine.has(c))
      if (both) throw new ConflictError(`${o.name} is already recognised by the ${both}. One message can only belong to one customer.`)
    }
  }

  private async checkWorkflows(tx: Database, workflows: Record<string, string>, before: Record<string, string> = {}): Promise<Record<string, string>> {
    const out = Object.fromEntries(Object.entries(workflows).filter(([from, to]) => to && to !== from))
    const known = new Set((await tx.query('select distinct workflow from bundles')).map((r) => r.workflow as string))
    // one that was there before and is gone now stays as it was: it does nothing, and must not stop another change
    for (const [from, to] of Object.entries(out)) if (before[from] !== to) for (const w of [from, to]) if (!known.has(w)) throw bad(`There is no workflow "${w}".`)
    return out
  }

  private async audit(tx: Database, tenantId: string, by: string, action: string, id: string, detail: object = {}) {
    await tx.query('insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,$3,$4,$5::jsonb)', [tenantId, by, action, id, JSON.stringify(detail)])
  }

  /**
   * Who a message is from and which workflow it goes to. A customer the caller names wins and is kept as it is, known or not.
   * `ownWorkflow` false (a test, or a run on a draft): the workflow that was asked for is the one that runs.
   */
  async resolve(tenantId: string, a: CustomerMessage & { workflow: string; customer?: string; ownWorkflow: boolean }): Promise<{ customer?: string; workflow: string; recognised?: Recognised }> {
    const db = this.root.forTenant(tenantId)
    const rows = await db.query('select id, match, workflows from client_customers where active order by id')
    let customer: string | undefined
    let recognised: Recognised | undefined
    if (a.customer) {
      customer = a.customer
      recognised = { by: 'given' }
    } else {
      const m = matchCustomer(rows as { id: string; match: CustomerRule[] }[], a)
      if (m && 'unclear' in m) recognised = { by: 'unclear' }
      else if (m) {
        customer = m.id
        recognised = { by: m.rule.kind, ...(m.rule.kind === 'header' ? { place: m.rule.name } : m.rule.kind === 'field' ? { place: m.rule.path } : {}) }
      }
    }
    const own = a.ownWorkflow && customer ? (rows.find((r) => r.id === customer)?.workflows ?? {}) : {}
    const to = Object.hasOwn(own, a.workflow) ? (own[a.workflow] as string) : undefined
    const live = to && (await db.query(`select 1 from bundle_labels where workflow = $1 and label = 'live'`, [to])).length > 0
    return { customer, workflow: live ? to : a.workflow, recognised }
  }

  /** Whose message a pasted sample is, by the rules as they are saved. Nothing of the sample is kept. */
  async test(tenantId: string, id: string, text: string) {
    await this.get(tenantId, id)
    const message = sampleMessage(text)
    const rows = await this.root.forTenant(tenantId).query('select id, name, match from client_customers where active order by id')
    const m = matchCustomer(rows as unknown as { id: string; match: CustomerRule[] }[], message)
    const nameOf = (x: string) => rows.find((r) => r.id === x)!.name as string
    if (m && 'unclear' in m) return { customer: null, rule: null, unclear: m.unclear.map(nameOf), isThis: false }
    return { customer: m ? { id: m.id, name: nameOf(m.id) } : null, rule: m?.rule ?? null, unclear: [] as string[], isThis: m?.id === id }
  }
}

function withNumbers(c: ClientCustomer, n: CustomerNumbers = { runs: 0, finished: 0, failed: 0, costUsd: 0, lastRunAt: null }): CustomerListItem {
  const ended = n.finished + n.failed
  return { ...c, ...n, success: ended ? n.finished / ended : null }
}
