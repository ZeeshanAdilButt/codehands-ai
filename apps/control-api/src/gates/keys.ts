import type { Gate } from '../permissions.ts'

/**
 * The routes that make, list and revoke keys for other products. A key lets somebody into the workspace, as a seat
 * does, so the permission is the one that guards members: the agency owner and the client's own admin.
 */
export const KEY_GATES: Record<string, Gate> = {
  'GET /v1/api-keys': { perm: 'members.manage' },
  'POST /v1/api-keys': { perm: 'members.manage' },
  'DELETE /v1/api-keys/:id': { perm: 'members.manage' },
}
