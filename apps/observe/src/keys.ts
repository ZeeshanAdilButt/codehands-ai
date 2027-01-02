import type { Database } from './d1.ts'

/** Keys for other products. A key belongs to one project. We keep its SHA-256 only, so it is shown once. */

export const SCOPES = ['write', 'read', 'erase'] as const
export type Scope = (typeof SCOPES)[number]
export interface Key { id: string; name: string; scopes: Scope[]; createdBy: string; createdAt: number; lastUsedAt: number | null; revokedAt: number | null }

const FORM = /^cho_([a-z0-9]{12})\.([a-f0-9]{64})$/
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
const random = (bytes: number) => hex(crypto.getRandomValues(new Uint8Array(bytes)))
const hashOf = async (secret: string) => hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret))))

function same(a: string, b: string): boolean {
  let different = a.length ^ b.length
  for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1))
  return different === 0
}

export async function makeKey(db: Database, project: string, name: string, scopes: Scope[], by: string, now: number): Promise<{ id: string; key: string }> {
  const id = random(6)
  const secret = random(32)
  await db.prepare('INSERT INTO api_keys (id, project_id, name, hash, scopes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(id, project, name, await hashOf(secret), scopes.join(','), by, now).run()
  return { id, key: `cho_${id}.${secret}` }
}

/** The project and rights of a good key, or nothing: a wrong, unknown and revoked key look the same. */
export async function checkKey(db: Database, header: string | undefined, now: number): Promise<{ project: string; scopes: Scope[] } | null> {
  const parts = FORM.exec(/^Bearer (\S+)$/i.exec(header ?? '')?.[1] ?? '')
  if (!parts) return null
  const row = await db.prepare('SELECT project_id, hash, scopes, last_used_at, revoked_at FROM api_keys WHERE id = ?').bind(parts[1]!)
    .first<{ project_id: string; hash: string; scopes: string; last_used_at: number | null; revoked_at: number | null }>()
  const hash = await hashOf(parts[2]!)
  if (!row || !same(hash, row.hash) || row.revoked_at !== null) return null
  // once a minute is enough to see that a key is in use
  if (now - (row.last_used_at ?? 0) > 60_000) await db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').bind(now, parts[1]!).run()
  return { project: row.project_id, scopes: row.scopes.split(',') as Scope[] }
}

export async function keys(db: Database, project: string): Promise<Key[]> {
  const { results } = await db.prepare('SELECT id, name, scopes, created_by createdBy, created_at createdAt, last_used_at lastUsedAt, revoked_at revokedAt FROM api_keys WHERE project_id = ? ORDER BY created_at DESC').bind(project).all<Omit<Key, 'scopes'> & { scopes: string }>()
  return results.map((k) => ({ ...k, scopes: k.scopes.split(',') as Scope[] }))
}

export async function revokeKey(db: Database, project: string, id: string, now: number): Promise<boolean> {
  return (await db.prepare('UPDATE api_keys SET revoked_at = coalesce(revoked_at, ?) WHERE project_id = ? AND id = ?').bind(now, project, id).run()).meta.changes > 0
}
