import type { DatabaseRoot } from '@ap/ports'

export interface AssistantDeps {
  root: DatabaseRoot
}

/** Chat assistants and their conversations. See docs/assistants.md. */
export class AssistantService {
  constructor(private d: AssistantDeps) {}
}
