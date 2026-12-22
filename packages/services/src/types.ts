import type { ModelCapability } from '@ap/core'

export interface ModelInfo {
  provider?: string
  inputPerMTok: number
  outputPerMTok: number
  enabled?: boolean
  fallback?: string
  capabilities?: ModelCapability[]
  contextWindow?: number
}
