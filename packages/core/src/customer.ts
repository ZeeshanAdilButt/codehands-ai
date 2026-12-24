import { getPath, isPath } from './paths.ts'

/**
 * The customers of a client (a workspace): how a message is recognised as theirs, and their values in a prompt.
 * No database here: the same rules decide for a real message, for a sample on the screen and in a test.
 */

/** What a message says about who sent it. `header` and `field` compare one named place; a field may equal one of several values. */
export type CustomerRule =
  | { kind: 'address'; value: string }
  | { kind: 'domain'; value: string }
  | { kind: 'header'; name: string; value: string }
  | { kind: 'field'; path: string; values: string[] }
export type CustomerRuleKind = CustomerRule['kind']

/** The order the rules are tried in, the more exact one first. The first kind that finds anybody decides. */
export const CUSTOMER_RULE_ORDER: readonly CustomerRuleKind[] = ['address', 'domain', 'header', 'field']

/** The address inside `Ana Berg <ana@contoso.example>`, in small letters. Undefined when there is not exactly one. */
export function mailAddress(text: unknown): string | undefined {
  if (typeof text !== 'string') return undefined
  // a display name may hold an address too: what stands in the brackets is the sender
  const inside = /<([^<>]*)>\s*$/.exec(text.trim())
  const a = (inside ? inside[1]! : text).trim().toLowerCase()
  return /^[^\s@<>,;"]+@[^\s@<>,;"]+$/.test(a) ? a : undefined
}

/** The sender in a payload: `from`, as mail and web forms carry it. */
function senderOf(payload: unknown): string | undefined {
  const from = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).from : undefined
  if (from && typeof from === 'object' && !Array.isArray(from)) return mailAddress((from as Record<string, unknown>).address ?? (from as Record<string, unknown>).email)
  return mailAddress(from)
}

const plain = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined)

export interface CustomerMessage { payload: unknown; headers?: Record<string, string> }

function holds(rule: CustomerRule, m: { sender?: string; headers: Map<string, string>; payload: unknown }): boolean {
  if (rule.kind === 'address') return !!m.sender && m.sender === rule.value.toLowerCase()
  // exactly this domain: a longer one that ends the same may be somebody else
  if (rule.kind === 'domain') return !!m.sender && m.sender.slice(m.sender.lastIndexOf('@') + 1) === rule.value.toLowerCase()
  if (rule.kind === 'header') return m.headers.get(rule.name.toLowerCase()) === rule.value.trim()
  const found = isPath(rule.path) ? plain(getPath(m.payload, rule.path)) : undefined
  return found !== undefined && rule.values.some((v) => v.trim() === found)
}

export interface CustomerMatch { id: string; rule: CustomerRule }
/**
 * Who a message is from. Undefined when nobody's rule fits, and also when rules of the same kind point at two customers
 * (two different fields, say): that is not known, and it is never guessed.
 */
export function matchCustomer(customers: { id: string; match: CustomerRule[] }[], message: CustomerMessage): CustomerMatch | { unclear: string[] } | undefined {
  const m = {
    sender: senderOf(message.payload), payload: message.payload,
    headers: new Map(Object.entries(message.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v).trim()])),
  }
  for (const kind of CUSTOMER_RULE_ORDER) {
    const found = customers.flatMap((c) => {
      const rule = c.match.find((r) => r.kind === kind && holds(r, m))
      return rule ? [{ id: c.id, rule }] : []
    })
    if (found.length === 1) return found[0]
    if (found.length) return { unclear: found.map((f) => f.id) }
  }
  return undefined
}

/** One name per thing a rule claims, so two customers that claim the same can be told. */
export function claimsOf(rule: CustomerRule): string[] {
  if (rule.kind === 'address' || rule.kind === 'domain') return [`${rule.kind} ${rule.value.toLowerCase()}`]
  if (rule.kind === 'header') return [`header ${rule.name.toLowerCase()} = ${rule.value.trim()}`]
  return rule.values.map((v) => `field ${rule.path} = ${v.trim()}`)
}

// ---- values in a prompt ------------------------------------------------------------------------------------------

/** `text` is the prompt's own; the others stand where a `{{customer.x}}` was. `missing` keeps the placeholder as it was written. */
export interface CustomerPart { from: 'text' | 'value' | 'default' | 'missing'; text: string; name?: string }

const PLACE = /\{\{\s*customer\.([A-Za-z0-9_]+)\s*(?:\|([^{}]*))?\}\}/g

/**
 * Takes a prompt apart at `{{customer.tone}}` and `{{customer.tone|friendly}}`. A box that passes a `customer` of its own with
 * that field keeps it: the place stays for the box's value. Nothing else in the prompt is touched.
 */
export function customerParts(template: string, values: Record<string, string>, own: Record<string, unknown> = {}): CustomerPart[] {
  const out: CustomerPart[] = []
  const add = (p: CustomerPart) => {
    const last = out.at(-1)
    if (p.from === 'text' && last?.from === 'text') last.text += p.text
    else if (p.text || p.from !== 'text') out.push(p)
  }
  let at = 0
  for (const m of template.matchAll(PLACE)) {
    add({ from: 'text', text: template.slice(at, m.index) })
    at = m.index + m[0].length
    const name = m[1]!
    if (getPath(own, `$.customer.${name}`) !== undefined) add({ from: 'text', text: `{{customer.${name}}}` })
    else if (Object.hasOwn(values, name)) add({ from: 'value', name, text: values[name]! })
    else if (m[2] !== undefined) add({ from: 'default', name, text: m[2].trim() })
    else add({ from: 'missing', name, text: m[0] })
  }
  add({ from: 'text', text: template.slice(at) })
  return out
}
