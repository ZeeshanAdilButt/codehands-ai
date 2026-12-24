/** The words the screens use about a customer: how they are recognised, what a run used. Pure, so it can be tested without a browser. */

export type Rule =
  | { kind: 'address' | 'domain'; value: string }
  | { kind: 'header'; name: string; value: string }
  | { kind: 'field'; path: string; values: string[] }
export interface Recognised { by: Rule['kind'] | 'given' | 'unclear'; place?: string }

export const RULE_KINDS: { id: Rule['kind']; label: string }[] = [
  { id: 'domain', label: 'Mail domain' },
  { id: 'address', label: 'Mail address' },
  { id: 'field', label: 'Field in the data' },
  { id: 'header', label: 'Web request header' },
]
export const ruleLabel = (kind: Rule['kind']): string => RULE_KINDS.find((k) => k.id === kind)!.label

/** `$.order.account` is written `order.account` for people. */
const field = (path: string) => path.replace(/^\$\.?/, '')
export const ruleValue = (r: Rule): string =>
  r.kind === 'field' ? `${field(r.path)} is ${r.values.join(' or ')}` : r.kind === 'header' ? `${r.name} is ${r.value}` : r.value

/** For a list: the first two rules, and how many more there are. */
export function rulesInShort(rules: Rule[]): string {
  const more = rules.length - 2
  return rules.slice(0, 2).map(ruleValue).join(', ') + (more > 0 ? ` and ${more} more` : '')
}

export function recognisedBy(r: Recognised): string {
  if (r.by === 'given') return 'named by the caller'
  if (r.by === 'domain') return 'recognised by the mail domain'
  if (r.by === 'address') return 'recognised by the mail address'
  if (r.by === 'header') return `recognised by the header ${r.place}`
  if (r.by === 'field') return `recognised by the field ${field(r.place ?? '')}`
  return 'Customer not known: the rules of more than one customer fit'
}

/**
 * What the run page says after the customer's name: ", recognised by the mail domain, customer text version 3".
 * Empty when there is nothing to say.
 */
export function runCustomerLine(r: { customer: string | null; recognised: Recognised | null; usedCustomerTexts: { key: string; version: number | null }[] }): string {
  if (!r.customer) return r.recognised?.by === 'unclear' ? recognisedBy(r.recognised) : ''
  const known = r.usedCustomerTexts.filter((t) => t.version !== null)
  const texts = known.length === 1 ? `customer text version ${known[0]!.version}` : known.length ? `customer texts ${known.map((t) => `${t.key} version ${t.version}`).join(', ')}` : ''
  return ['', r.recognised ? recognisedBy(r.recognised) : '', texts].filter((x, i) => i === 0 || x).join(', ')
}

/** What a person typed for a rule, as the rule. A field may have several values, with a comma between them. */
export function ruleOf(kind: Rule['kind'], place: string, value: string): Rule {
  if (kind === 'field') return { kind, path: place.trim(), values: value.split(',').map((v) => v.trim()).filter(Boolean) }
  if (kind === 'header') return { kind, name: place.trim(), value: value.trim() }
  return { kind, value: value.trim() }
}
/** `contoso.example` is a domain, `ana@contoso.example` an address. */
export const mailRule = (text: string): Rule => (/^[^@]+@/.test(text.trim()) ? { kind: 'address', value: text.trim() } : { kind: 'domain', value: text.trim() })
