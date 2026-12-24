import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { deploy, manual, miniPlatform, T } from './helpers.ts'

/** Cancelling a run that is running stops its box, marks it cancelled once and never records the late answer. */

const slow = (seen: { started: boolean; aborted: boolean }, heeds: boolean) => defineComponent({
  kind: 'code',
  name: 'code/slow',
  config: z.object({}),
  input: z.object({ n: z.number() }),
  output: z.object({ n: z.number() }),
  async run({ input, ctx }) {
    seen.started = true
    await new Promise<void>((done) => {
      const t = setTimeout(done, heeds ? 20_000 : 2_000)
      ctx.signal.addEventListener('abort', () => {
        seen.aborted = true
        if (heeds) { clearTimeout(t); done() }
      })
    })
    return { n: input.n }
  },
})

const yaml = `workflow: slow
version: 1
nodes:
  start: { use: triggers/manual }
  a: { use: code/slow, in: { n: $.trigger.n } }
edges:
  - start -> a
`

for (const heeds of [true, false]) {
  describe(`cancel while a box ${heeds ? 'listens to' : 'ignores'} the stop signal`, () => {
    it('stops the run and records nothing after the cancel', async () => {
      const seen = { started: false, aborted: false }
      const p = await miniPlatform([manual, slow(seen, heeds)])
      await deploy(p, yaml)
      const { runId } = await p.services.ingress.api(T, 'slow', { n: 1 })
      const working = p.worker.drain()
      while (!seen.started) await new Promise((r) => setTimeout(r, 20))
      expect(await p.services.runs.cancel(T, runId)).toBe(true)
      expect(await p.services.runs.cancel(T, runId)).toBe(false)
      const from = Date.now()
      await working
      expect(Date.now() - from).toBeLessThan(10_000)
      expect(seen.aborted).toBe(true)
      const view = (await p.services.runs.get(T, runId))!
      expect(view.run.status).toBe('cancelled')
      expect(view.nodes.find((n) => n.nodeId === 'a')!.status).toBe('cancelled')
      const events = await p.root.forTenant(T).query<{ type: string; node_id: string | null }>('select type, node_id from events where run_id = $1 order by seq', [runId])
      const types = events.map((e) => e.type)
      expect(types.filter((t) => t === 'run.cancelled')).toHaveLength(1)
      expect(types.slice(types.indexOf('run.cancelled') + 1)).toEqual([])
      expect(await p.queue.claim('runs')).toBeFalsy()
      await p.close()
    }, 60_000)
  })
}
