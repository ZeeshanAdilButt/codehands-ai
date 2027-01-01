import type { Tool } from '@ap/ports'

/**
 * Finds the passages of the workspace's own documents that answer a question. The answer is recorded like every tool call,
 * so a replay works with the passages as they were when the run happened, whatever was changed in the documents since,
 * and asks no model to sort them again.
 */
export const searchKnowledge: Tool = {
  name: 'search-knowledge',
  description: 'Searches a knowledge base of the workspace. Input {base, question, take?, tags?}. Answers {found, passages, searched, warnings}; a passage has an id to cite, a title, its text and how well it matches.',
  inputSchema: {
    type: 'object', required: ['base', 'question'],
    properties: { base: { type: 'string' }, question: { type: 'string' }, take: { type: 'integer' }, tags: { type: 'array', items: { type: 'string' } } },
  },
  readOnly: true,
  async call(input, { knowledge, signal, model }) {
    if (!knowledge) throw new Error('search-knowledge needs the knowledge service, and this platform did not provide one')
    const { base, question, take, tags } = input as { base: string; question: string; take?: number; tags?: string[] }
    return knowledge.search(base, question, { take, tags, signal, model })
  },
}
