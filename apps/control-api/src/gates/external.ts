import type { Gate } from '../permissions.ts'

/**
 * The routes another product calls with a key, all under /v1/x. Each names the one scope a key needs for it. The guard
 * lets nothing but such a key in, and takes the workspace from the key. What a key reaches beyond its scope (which
 * collections, which assistants, which customer, which view) is decided in the handlers: see `external-routes.ts`.
 */
export const EXTERNAL_GATES: Record<string, Gate> = {
  'GET /v1/x/collections': { key: 'documents.read' },
  'POST /v1/x/collections': { key: 'settings.write' },
  'GET /v1/x/collections/:name': { key: 'settings.read' },
  'PATCH /v1/x/collections/:name': { key: 'settings.write' },
  'GET /v1/x/collections/:name/documents': { key: 'documents.read' },
  'POST /v1/x/collections/:name/documents': { key: 'documents.write' },
  'GET /v1/x/collections/:name/documents/:id': { key: 'documents.read' },
  'PUT /v1/x/collections/:name/documents/:id': { key: 'documents.write' },
  'DELETE /v1/x/collections/:name/documents/:id': { key: 'documents.write' },
  // can ask the embedding model and the model that writes lines of context, which costs money
  'POST /v1/x/collections/:name/reindex': { key: 'documents.write' },
  'POST /v1/x/collections/:name/search': { key: 'documents.read' },
  'GET /v1/x/assistants': { key: 'chat' },
  'GET /v1/x/assistants/:name': { key: 'chat' },
  // the handler also asks for a key with the admin view
  'PATCH /v1/x/assistants/:name': { key: 'settings.write' },
  'POST /v1/x/assistants/:name/ask': { key: 'chat' },
  'GET /v1/x/conversations/:id': { key: 'chat' },
  'GET /v1/x/conversations/:id/turns/:turn': { key: 'chat' },
}
