import { z } from 'zod'
import { defineComponent } from '../define.ts'

/**
 * Calls one named tool, for example an MCP tool (`mcp.<server>.<tool>`). The call goes through `ctx.tools`, so it is
 * recorded with its input and output like every outside call, and replay answers it from the record.
 */
export default defineComponent({
  kind: 'code',
  name: 'code/call-tool',
  description: 'Calls a tool by name (including tools from MCP servers) and returns its answer.',
  config: z.object({ tool: z.string() }),
  tools: ['*'],
  input: z.object({ args: z.record(z.string(), z.any()).default({}) }),
  output: z.object({ result: z.any() }),
  async run({ input, config, ctx }) {
    return { result: await ctx.tools.call(config.tool, input.args) }
  },
})
