import type { Context } from 'hono'
import type { KeyScope, KeyView, Membership, Principal, Role } from '@ap/services'

export class HttpError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 503, message: string) {
    super(message)
  }
}

/** Who is calling, once the guard has looked at the request. */
export interface Caller {
  /** `service`: the shared machine key (AP_API_KEY). `user`: a signed-in person. `key`: another product, with a key made for it (`chk_...`). */
  kind: 'service' | 'user' | 'key'
  /** The role that applies to this request: in the chosen workspace, or the best one for routes that span workspaces. A key has the least one, and no seat. */
  role: Role
  /** Every seat the person holds. A service key counts as one agency owner seat. */
  memberships: Membership[]
  user?: Principal
  /** The session token the request came with, to sign out. */
  token?: string
  // ---- only with kind `key` (see KeyCaller) ----
  id?: string
  scopes?: KeyScope[]
  customer?: string | null
  view?: KeyView
  assistants?: string[] | null
  bases?: string[] | null
}

/** Another product calling with its key. The workspace is the one in the key (`c.get('tenant')`). */
export interface KeyCaller extends Caller {
  kind: 'key'
  /** The id of the key, not the key. */
  id: string
  scopes: KeyScope[]
  /** The one customer the key speaks for. null: the other product names the customer itself. */
  customer: string | null
  /** Which view of an assistant's reply leaves the server. Taken from the key, never from the request. */
  view: KeyView
  /** null: every assistant that is open to other products. */
  assistants: string[] | null
  /** null: every collection that is open to other products. */
  bases: string[] | null
}

/**
 * The key a route for other products was called with. The guard only lets a key through to a route with a
 * `{ key: scope }` gate, so a handler behind any other gate that asks is refused.
 */
export function keyOf(c: Context<any>): KeyCaller {
  const caller = c.get('caller') as Caller | undefined
  if (caller?.kind !== 'key') throw new HttpError(403, 'this route is for another product that calls with its key')
  return caller as KeyCaller
}

export type Env = { Variables: { tenant: string; role: Role; actor: string; caller: Caller; allowPrompts: boolean; requestId: string; runId?: string; logged?: boolean } }
