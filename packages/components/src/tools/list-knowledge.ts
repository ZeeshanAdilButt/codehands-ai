import type { Tool } from '@ap/ports'

/**
 * Lists the collections of documents (knowledge bases) that the box which asks may read: the scope of its run decides,
 * never the input. An assistant uses it to find the collections that belong to the customer of its conversation. The
 * answer is recorded like every tool call, so a replay works with the list as it was.
 */
export const listKnowledge: Tool = {
  name: 'list-knowledge',
  description: 'Lists the knowledge bases this step may read. No input. Answers {bases}; a base has its short name, its title and, when it belongs to one customer, that customer.',
  inputSchema: { type: 'object', properties: {} },
  standIn: { answer: { bases: [] }, read: true },
  readOnly: true,
  async call(_input, { knowledge }) {
    if (!knowledge) throw new Error('list-knowledge needs the knowledge service, and this platform did not provide one')
    // a knowledge service that cannot list answers with none: nothing is guessed from names
    const bases = (await knowledge.bases?.()) ?? []
    return { bases: bases.map((b) => ({ name: b.name, title: b.title, ...(b.customer ? { customer: b.customer } : {}) })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) }
  },
}
