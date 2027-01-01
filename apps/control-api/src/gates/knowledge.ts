import type { Gate } from '../permissions.ts'

/**
 * The routes added to the knowledge base: versions, index again, the test bench. A collection that only builders may
 * open asks for `build.write` in the handler of each read route too (see `knowledge-routes.ts`).
 */
export const KNOWLEDGE_GATES: Record<string, Gate> = {
  'GET /v1/knowledge/:base/documents/:id/versions': { perm: 'platform.read' },
  'GET /v1/knowledge/:base/documents/:id/versions/:n': { perm: 'platform.read' },
  // makes another content the one that is searched
  'POST /v1/knowledge/:base/documents/:id/versions/:n/restore': { perm: 'build.write' },
  // can ask the embedding model and the model that writes lines of context, which costs money
  'POST /v1/knowledge/:base/reindex': { perm: 'build.write' },
  // can ask a model that sorts and the embedding model, which costs money
  'POST /v1/knowledge/:base/bench': { perm: 'build.write' },
  'GET /v1/knowledge/:base/bench': { perm: 'platform.read' },
}
