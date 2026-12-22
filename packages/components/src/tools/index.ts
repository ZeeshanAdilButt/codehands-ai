import type { Tool } from '@ap/ports'
import { convertToText } from './convert-to-text.ts'
import { searchMemory } from './search-memory.ts'

/** The callable tools. A component lists the ones it may call in its `tools` field. */
export const tools: Tool[] = [convertToText, searchMemory]
