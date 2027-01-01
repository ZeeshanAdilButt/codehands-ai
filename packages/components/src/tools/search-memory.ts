import type { Tool } from '@ap/ports'

/**
 * Finds approved memories (rules and facts a person confirmed) that match some words. The answer is recorded
 * like every tool call, so a replay sees the memories as they were when the run happened.
 */
export const searchMemory: Tool = {
  name: 'search-memory',
  description: 'Looks up approved memories by words. Returns the best matches with a score (how many words matched).',
  readOnly: true,
  async call(input, { memory }) {
    if (!memory) throw new Error('search-memory needs the memory service, and this platform did not provide one')
    const { query, limit } = input as { query: string; limit?: number }
    return { matches: await memory.search(query, { limit }) }
  },
}
