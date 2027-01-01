/** Keys for other products: what the API gives, the words for it, and what the form to make one sends. */
export interface ApiKey {
  id: string; name: string
  /** The key up to the first characters of its secret, so that people can tell their keys apart. Never the key. */
  start: string
  scopes: string[]; customer: string | null; view: string
  /** Null: every assistant or collection that is open to other products. */
  assistants: string[] | null; bases: string[] | null
  turnsPerDay: number | null; turnsToday: number
  createdBy: string; createdAt: string; lastUsedAt: string | null; expiresAt: string | null; revokedAt: string | null
}
/** What the list answers: the keys, and the scopes and views a key may have, as the server names them. */
export interface KeyList { keys: ApiKey[]; scopes: string[]; views: string[] }
/** The answer to making one: the only time the whole key is given. */
export type NewKey = ApiKey & { key: string }

/** Each scope: a short name and a sentence that says what a product may do with it. */
const SCOPES: Record<string, [string, string]> = {
  'documents.read': ['Read and search documents', 'List the collections that are open to other products, read their documents and search them.'],
  'documents.write': ['Change documents', 'Add, replace and delete documents in those collections, and index a collection again. A key kept to one customer changes only the collections of that customer.'],
  'settings.read': ['Read settings', 'Read how a collection is cut and searched.'],
  'settings.write': ['Change settings', 'Make a collection, which is open to other products from the start, and change its title and how it is cut and searched. With the view of your own people and no customer chosen, also change the title of an assistant, how it speaks and what it shows, whether it answers only from what was found, when a person takes over and what the customer is told then, how much of a conversation it reads, whether it rewrites a follow-up question before it searches, and how many model steps a turn may take.'],
  chat: ['Chat', 'List the assistants this key reaches, send them messages and read the conversations. An assistant is reached when it is open to other products and so is every collection it is set to read.'],
}
/** What else the list of collections and the switches of collections decide, beyond what may be read and changed. */
export const COLLECTIONS_AND_CHAT = 'This also decides what the key can chat with. An assistant that is set to read a collection which is switched off for other products is hidden from every key, and one that reads a collection off the list of this key is hidden from this key. Of the collections that belong to the customer of a conversation, an answer for a key reads only those that are open to other products and, when the key has a list, on it.'
/** A scope the server names and this screen has no words for is still shown and can still be chosen. */
export const scopeWords = (scope: string): [string, string] => SCOPES[scope] ?? [scope, 'A newer scope that this page has no sentence for yet. The page about the routes for other products says what it opens.']

const VIEWS: Record<string, [string, string]> = {
  customer: ['What a customer may see', 'The answer, and of its sources only what each assistant shows to customers. For a shop, a portal or a help widget.'],
  admin: ['What your own people see', 'Also the passages with their scores, the steps and the cost. Only for a product that your own staff uses.'],
}
export const viewWords = (view: string): [string, string] => VIEWS[view] ?? [view, 'A newer view that this page has no sentence for yet.']

export type KeyState = 'active' | 'expired' | 'revoked'
/** Revoked wins over expired: it says that a person ended it. */
export const keyState = (k: Pick<ApiKey, 'revokedAt' | 'expiresAt'>, now: Date = new Date()): KeyState =>
  k.revokedAt ? 'revoked' : k.expiresAt && new Date(k.expiresAt).getTime() <= now.getTime() ? 'expired' : 'active'
export const STATE: Record<KeyState, string> = { active: 'Works', expired: 'Expired', revoked: 'Revoked' }

/** The form to make a key, as a person fills it in. */
export interface KeyForm {
  name: string; scopes: string[]
  /** The id of one customer, or empty when the other product names the customer itself. */
  customer: string
  view: string
  /** Off: every collection that is open to other products. On: only the ones in `bases`. The same for assistants. */
  someBases: boolean; bases: string[]
  someAssistants: boolean; assistants: string[]
  /** Chat turns in one day, typed. Empty: no limit. */
  turns: string
  /** A date and time as `<input type="datetime-local">` gives it, in the time of this computer. Empty: until it is revoked. */
  expires: string
}
export const emptyForm = (): KeyForm => ({ name: '', scopes: [], customer: '', view: 'customer', someBases: false, bases: [], someAssistants: false, assistants: [], turns: '', expires: '' })

/** The typed number of turns: null for no limit, or undefined when it is no whole number the server takes. */
export function turnsOf(typed: string): number | null | undefined {
  if (!typed.trim()) return null
  const n = Number(typed)
  return Number.isInteger(n) && n >= 0 && n <= 1_000_000 ? n : undefined
}
/** The typed date and time as the server takes it: null for none, or undefined when it cannot be read. */
export function expiryOf(typed: string): string | null | undefined {
  if (!typed.trim()) return null
  const d = new Date(typed)
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
}

/** Why the form cannot be sent as it is, or nothing. The server checks the same again. */
export function formWrong(f: KeyForm, now: Date = new Date()): string | undefined {
  if (!f.name.trim()) return 'Give the key a name, such as the product that will use it.'
  if (!f.scopes.length) return 'Choose at least one thing the key may do.'
  if (f.someBases && !f.bases.length) return 'Choose at least one collection, or let the key reach every collection that is open to other products.'
  if (f.someAssistants && !f.assistants.length) return 'Choose at least one assistant, or let the key reach every assistant that is open to other products.'
  if (turnsOf(f.turns) === undefined) return 'Turns a day is a whole number from 0 to 1,000,000, or empty for no limit.'
  const until = expiryOf(f.expires)
  if (until === undefined) return 'The day it stops working cannot be read as a date and time.'
  if (until !== null && new Date(until).getTime() <= now.getTime()) return 'The day it stops working has passed already.'
  return undefined
}

/** What making a key sends. What is left open is left out, which the server reads as no limit. */
export function keyBody(f: KeyForm): Record<string, unknown> {
  const turns = turnsOf(f.turns)
  const until = expiryOf(f.expires)
  return {
    name: f.name.trim(), scopes: f.scopes, view: f.view,
    ...(f.customer.trim() ? { customer: f.customer.trim() } : {}),
    ...(f.someBases ? { bases: f.bases } : {}),
    ...(f.someAssistants ? { assistants: f.assistants } : {}),
    ...(typeof turns === 'number' ? { turnsPerDay: turns } : {}),
    ...(until ? { expiresAt: until } : {}),
  }
}

const listed = (names: string[]) => (names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', '))
/** What a key is kept to, in a line: the customer, the collections and the assistants. */
export function keptTo(k: Pick<ApiKey, 'customer' | 'bases' | 'assistants'>): string {
  const parts = [
    k.customer ? `The customer ${k.customer}` : '',
    k.bases ? (k.bases.length ? `${k.bases.length === 1 ? 'Collection' : 'Collections'}: ${listed(k.bases)}` : 'No collection') : '',
    k.assistants ? (k.assistants.length ? `${k.assistants.length === 1 ? 'Assistant' : 'Assistants'}: ${listed(k.assistants)}` : 'No assistant') : '',
  ].filter(Boolean)
  return parts.length ? parts.join('. ') : 'Everything that is open to other products'
}
/** The chat turns of today against the limit of the key. */
export const turnsWords = (k: Pick<ApiKey, 'turnsPerDay' | 'turnsToday'>): string =>
  k.turnsPerDay === null ? `${k.turnsToday.toLocaleString('en-US')} today, no limit` : `${k.turnsToday.toLocaleString('en-US')} of ${k.turnsPerDay.toLocaleString('en-US')} today`
