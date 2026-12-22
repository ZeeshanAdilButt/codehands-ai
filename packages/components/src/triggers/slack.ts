import { z } from 'zod'
import { defineComponent } from '../define.ts'

/** Starts a workflow from a Slack Events API callback (normalized and deduped by IngressService). */
export default defineComponent({
  kind: 'trigger',
  name: 'triggers/slack',
  description: 'A Slack message or event arrives via webhook. Gives channel, user, text, threadTs and eventId.',
  config: z.object({ channel: z.string().optional() }),
  input: z.object({
    eventId: z.string(),
    type: z.string(),
    channel: z.string().default(''),
    user: z.string().default(''),
    text: z.string().default(''),
    threadTs: z.string().optional(),
    ts: z.string().optional(),
    teamId: z.string().optional(),
  }),
  output: z.object({
    eventId: z.string(),
    type: z.string(),
    channel: z.string(),
    user: z.string(),
    text: z.string(),
    threadTs: z.string().optional(),
    ts: z.string().optional(),
    teamId: z.string().optional(),
  }),
  async run({ input }) {
    return input
  },
})
