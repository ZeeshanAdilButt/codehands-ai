import { FatalError } from '@ap/core'
import type { Documents } from './index.ts'

/** A storage key is `tenant/...` with plain segments: no `..`, no `.`, no empty segment, no backslash. */
export function checkStorageKey(tenantId: string, key: string): void {
  const parts = key.split('/')
  const plain = !key.includes('\\') && !key.startsWith('/') && parts.every((p) => p !== '' && p !== '.' && p !== '..')
  if (!plain || parts[0] !== tenantId || parts.length < 2) {
    throw new FatalError(`storage key "${key}" is outside the folder of tenant "${tenantId}"`, 'storage_forbidden')
  }
}

/**
 * The only object store a box, a tool or ingress ever sees: every key must live under the tenant's own
 * folder. The raw store is shared between tenants; this wrapper is what keeps them apart.
 */
export function scopedDocuments(inner: Documents, tenantId: string): Documents {
  return {
    put: (key, data, meta) => (checkStorageKey(tenantId, key), inner.put(key, data, meta)),
    get: async (key) => (checkStorageKey(tenantId, key), inner.get(key)),
    exists: async (key) => (checkStorageKey(tenantId, key), inner.exists(key)),
    delete: async (key) => (checkStorageKey(tenantId, key), inner.delete(key)),
    list: (prefix) => inner.list(prefix.startsWith(`${tenantId}/`) ? prefix : `${tenantId}/`).then((keys) => keys.filter((k) => k.startsWith(prefix))),
  }
}
