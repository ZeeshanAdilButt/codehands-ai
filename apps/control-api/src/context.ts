import type { Membership, Principal, Role } from '@ap/services'

export class HttpError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 429 | 503, message: string) {
    super(message)
  }
}

/** Who is calling, once the guard has looked at the request. */
export interface Caller {
  /** `service`: the shared machine key (AP_API_KEY). `user`: a signed-in person. */
  kind: 'service' | 'user'
  /** The role that applies to this request: in the chosen workspace, or the best one for routes that span workspaces. */
  role: Role
  /** Every seat the person holds. A service key counts as one agency owner seat. */
  memberships: Membership[]
  user?: Principal
  /** The session token the request came with, to sign out. */
  token?: string
}

export type Env = { Variables: { tenant: string; role: Role; actor: string; caller: Caller; allowPrompts: boolean; requestId: string; runId?: string; logged?: boolean } }
