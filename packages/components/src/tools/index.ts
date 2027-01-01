import type { Tool } from '@ap/ports'
import { convertToText } from './convert-to-text.ts'
import { searchKnowledge } from './search-knowledge.ts'
import { listKnowledge } from './list-knowledge.ts'
import { searchMemory } from './search-memory.ts'
import { tableClaim, tableFind, tableInsert, tableUpdate } from './client-tables.ts'

/** The callable tools. A component lists the ones it may call in its `tools` field. */
export const tools: Tool[] = [convertToText, searchKnowledge, listKnowledge, searchMemory, tableInsert, tableFind, tableUpdate, tableClaim]
