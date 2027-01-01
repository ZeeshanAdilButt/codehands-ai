import type { DatabaseRoot } from '@ap/ports'

export interface ApiKeyDeps {
  root: DatabaseRoot
}

/** Keys with scopes for other products. See docs/external-api.md. */
export class ApiKeyService {
  constructor(private d: ApiKeyDeps) {}
}
