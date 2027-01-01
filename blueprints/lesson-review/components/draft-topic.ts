import { z } from 'zod'
import { defineComponent } from '@ap/components'

/** What a draft is about: its title and the goal it states. A search with the whole text would find something for every draft. */
export default defineComponent({
  kind: 'code',
  name: 'code/draft-topic',
  description: 'Takes the title and the stated goal out of a lesson draft, to search your own documents with. The goal is the line that begins with one of the words in `goal`. Without such a line the first paragraphs are used.',
  config: z.object({ goal: z.array(z.string()).min(1).default(['goal', 'goals', 'objective', 'objectives', 'learning goal']).meta({ title: 'Words a goal begins with' }) }),
  input: z.object({ text: z.string() }),
  output: z.object({ title: z.string(), goal: z.string(), topic: z.string() }),
  async run({ input, config }) {
    const paragraphs = input.text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean)
    const title = paragraphs[0]?.split('\n')[0]!.trim() ?? ''
    const named = config.goal.map((w) => w.toLowerCase())
    const goal = paragraphs.find((p) => named.includes(/^([^:\n]{1,40}):/.exec(p)?.[1]!.trim().toLowerCase() ?? ''))?.replace(/^[^:]+:\s*/, '').replace(/\s+/g, ' ') ?? ''
    return { title, goal, topic: goal ? `${title}\n${goal}` : paragraphs.slice(0, 2).join('\n').slice(0, 400) }
  },
})
