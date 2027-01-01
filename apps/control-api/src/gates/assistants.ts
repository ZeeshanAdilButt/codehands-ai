import type { Gate } from '../permissions.ts'

/**
 * The routes of chat assistants and their conversations. Reading needs `platform.read`; making, changing and
 * removing an assistant, and asking one from the console, needs `build.write`.
 */
export const ASSISTANT_GATES: Record<string, Gate> = {
  'GET /v1/assistants': { perm: 'platform.read' },
  'POST /v1/assistants': { perm: 'build.write' },
  'GET /v1/assistants/tools': { perm: 'platform.read' },
  'GET /v1/assistants/:name': { perm: 'platform.read' },
  'PATCH /v1/assistants/:name': { perm: 'build.write' },
  'DELETE /v1/assistants/:name': { perm: 'build.write' },
  'POST /v1/assistants/:name/ask': { perm: 'build.write' },
  'GET /v1/assistants/:name/conversations': { perm: 'platform.read' },
  'GET /v1/conversations/:id': { perm: 'platform.read' },
}
