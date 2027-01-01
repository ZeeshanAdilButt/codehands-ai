import { z } from 'zod'
import { FatalError, modelSpecSchema } from '@ap/core'
import { DEFAULT_ASSISTANT_SETTINGS } from '@ap/ports'
import { defineComponent } from '../define.ts'
import { assistantTurn } from '../assistant/turn.ts'
import { AssistantHistoryTurnSchema, AssistantReplySchema, AssistantSettingsSchema, MAX_ASSISTANT_STEPS } from '../assistant/types.ts'

/**
 * Answers one message the way an assistant is set up to: it makes a follow-up into a full question, searches the
 * collections of documents it may read, lets the model answer or look something up, and then checks the answer in
 * code. Which collections, tables and tools it may reach, whether a cite is real, whether anything was found and
 * whether the turn goes to a person are decided here, not by the model. See docs/assistants.md.
 *
 * The settings come with the message (a chat turn carries the settings of that day) or are written in the workflow
 * under `assistant`, so a workflow with no chat can use the box. Settings that come with the message are taken only
 * in a run that the assistant service started as a turn of a conversation (`ctx.chatTurn`). Anybody who may start
 * runs can write an input, so in every other run settings in the input stop the box.
 */
export default defineComponent({
  kind: 'agent',
  name: 'agents/assistant',
  description: 'Answers a question from the collections of documents, tables and tools it was given, with numbered sources. `found` is false when nothing covers the question, and `handover` says when a person should take over. Settings: under `assistant` in the config, or given as `settings` with the message.',
  config: z.object({
    /** Settings written in the workflow. In a turn of a conversation the settings that come with the message win. */
    assistant: AssistantSettingsSchema.optional(),
    /** The most model steps a turn may take in this workflow, whatever the settings say. */
    maxSteps: z.number().int().min(1).max(MAX_ASSISTANT_STEPS).optional(),
    /** The model that answers when the settings name none. */
    model: modelSpecSchema.default('fake-fast'),
    prompt: z.string().default('assistant.answer'),
    openPrompt: z.string().default('assistant.open'),
    rewritePrompt: z.string().default('assistant.rewrite'),
    // one try: a second one would ask the model again and call again the tools the first one called
    tries: z.number().int().min(1).default(1),
    // a turn is several model calls, not one
    timeout: z.number().default(300),
  }),
  // the tools it may call are the ones its settings allow, so the component allows any name and the turn checks each call
  tools: ['*'],
  prompts: ['assistant.answer', 'assistant.open', 'assistant.rewrite'],
  input: z.object({
    message: z.string().min(1),
    history: z.array(AssistantHistoryTurnSchema).optional(),
    settings: AssistantSettingsSchema.optional(),
    misses: z.number().int().min(0).optional(),
  }),
  output: AssistantReplySchema,
  async run({ input, config, ctx }) {
    // what the box may read and call is in its settings, and a run input is written by whoever started the run
    if (input.settings && !ctx.chatTurn) {
      throw new FatalError('The settings of an assistant are not taken from the input of a run. They come with a turn of a conversation, or they are written in the workflow under "assistant".', 'assistant_settings_in_input')
    }
    const settings = input.settings ?? config.assistant ?? DEFAULT_ASSISTANT_SETTINGS
    return assistantTurn(
      { ctx, settings, model: config.model, maxSteps: config.maxSteps, prompts: { answer: config.prompt, open: config.openPrompt, rewrite: config.rewritePrompt } },
      { message: input.message, history: input.history ?? [], misses: input.misses ?? 0 },
    )
  },
})
