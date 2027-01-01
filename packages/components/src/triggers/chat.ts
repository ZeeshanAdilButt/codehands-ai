import { z } from 'zod'
import { defineComponent } from '../define.ts'
import { AssistantTurnInputSchema } from '../assistant/types.ts'

/**
 * Starts a run from one message of a conversation with an assistant. The run is the turn: what was asked, the earlier
 * turns the model may see and the settings as they were that day are all in its input, so a replay answers the same.
 */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/chat',
  description: 'A message arrives in a conversation with an assistant. Gives the message, the earlier turns, the settings of the assistant as they were when it was asked, and how many answers in a row found nothing.',
  config: z.object({}),
  input: AssistantTurnInputSchema,
  output: AssistantTurnInputSchema,
  async run({ input }) {
    return input
  },
})
