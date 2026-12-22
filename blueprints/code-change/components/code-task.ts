import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { TaskFields } from './schemas.ts'

/** Starts a run from a change request: what to change, in which repository, and which agent should do it. */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/code-task',
  description: 'Someone asks for a code change (a ticket, a form, a chat command): a title, a description, the repository, and optionally which agent.',
  config: z.object({ source: z.string().default('tickets') }),
  input: z.object({
    title: z.string().min(1),
    description: z.string().min(1),
    repo: z.string().min(1),
    agent: z.enum(['claude', 'codex']).default('claude'),
    testCommand: z.string().optional(),
    model: z.string().optional(),
  }),
  output: TaskFields,
  async run({ input }) {
    return input
  },
})
