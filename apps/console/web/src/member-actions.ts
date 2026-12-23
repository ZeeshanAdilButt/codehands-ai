/** What People offers on a member's row. It mirrors what the server allows, which has the last word. */
export interface MemberActions { roles: string[]; remove: boolean; status: 'disable' | 'enable' | null; reset: boolean }

const CLIENT = ['client-admin', 'client-staff']
const AGENCY = ['agency-builder', 'agency-owner']
const NONE: MemberActions = { roles: [], remove: false, status: null, reset: false }

export function memberActions(viewer: { as: 'agency-owner' | 'client-admin'; userId: string | undefined }, m: { userId: string; role: string; status: string }): MemberActions {
  // nobody changes their own seat, and until it is known who is looking nothing is offered
  if (!viewer.userId || viewer.userId === m.userId) return NONE
  const agency = AGENCY.includes(m.role)
  if (viewer.as === 'client-admin') return agency ? NONE : { roles: CLIENT, remove: true, status: null, reset: false }
  return { roles: agency ? AGENCY : CLIENT, remove: true, status: m.status === 'disabled' ? 'enable' : 'disable', reset: m.status === 'active' }
}

interface Held { kind: string; to: string; createdAt: string; link: string | null }
/** A reset link lasts an hour; an older one is not offered. */
export const heldReset = <T extends Held>(outbox: T[] | undefined, email: string, now = Date.now()): T | undefined =>
  outbox?.find((m) => m.kind === 'reset' && m.to === email && !!m.link && now - Date.parse(m.createdAt) < 3600_000)
