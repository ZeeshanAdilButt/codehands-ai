/** A box that takes too long is told to stop, and nothing it does afterwards counts. */
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { defineComponent } from '@ap/components'
import { AnthropicProvider, FetchHttp, ModelGateway, OpenAICompatProvider } from '@ap/adapters'
import { createRestHttp } from '@ap/connectors'
import type { ModelProvider, Tool } from '@ap/ports'
import { deploy, manual, miniPlatform, runOnce, T } from './helpers.ts'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Resolves when the signal says stop. A thing that honours the signal ends like this. */
const stopped = (signal: AbortSignal) => new Promise<never>((_, rej) => signal.addEventListener('abort', () => rej(signal.reason), { once: true }))

const wf = (use: string, config = '{ timeout: 0.2, tries: 1 }') => `workflow: slow
version: 1
nodes:
  start: { use: triggers/manual }
  a: { use: ${use}, in: { n: $.trigger.n }, config: ${config} }
edges:
  - start -> a
`
const box = (run: Parameters<typeof defineComponent<any, { n: number }, { n: number }>>[0]['run'], extra: Record<string, unknown> = {}) =>
  defineComponent({ kind: 'code', name: 'code/slow', config: z.object({}), input: z.object({ n: z.number() }), output: z.object({ n: z.number() }), tools: ['*'], run, ...extra })

describe('a box that times out', () => {
  it('is told to stop, and the model call it was waiting for gets the same signal', async () => {
    let boxSignal: AbortSignal | undefined
    let modelStopped = false
    const comp = box(async ({ input, ctx }) => {
      boxSignal = ctx.signal
      await ctx.model.generate({ model: 'fake-x', prompt: 'q' })
      return input
    })
    const p = await miniPlatform([manual, comp], {
      fakeModel: (req) => {
        req.signal!.addEventListener('abort', () => (modelStopped = true), { once: true })
        return stopped(req.signal!)
      },
    })
    await deploy(p, wf('code/slow'))
    const r = await runOnce(p, 'slow', { n: 1 })
    expect(r.run.status).toBe('failed')
    expect(r.run.error).toMatch(/took longer than 0.2s/)
    expect(boxSignal!.aborted).toBe(true)
    expect(modelStopped).toBe(true)
    const call = r.events.find((e) => e.type === 'call.model')!
    expect(call.data.error).toMatch(/took longer than/)
    expect(call.data.output).toBeNull()
    await p.close()
  })

  it('records nothing from an answer that comes after it, and lets nothing else start', async () => {
    const after: string[] = []
    let calls = 0
    const tool: Tool = {
      name: 'late',
      // ignores the signal, like a system that cannot be stopped
      async call() {
        calls++
        await sleep(500)
        return { secret: 'late answer' }
      },
    }
    const comp = box(async ({ input, ctx }) => {
      try {
        await ctx.tools.call('late', {})
      } catch {
        // a box that carries on after the failure still cannot do anything
      }
      for (const [name, act] of Object.entries({
        tool: () => ctx.tools.call('late', {}),
        model: () => ctx.model.generate({ model: 'fake-x', prompt: 'q' }),
        connection: () => ctx.connections.http('x'),
        prompt: () => ctx.prompt('p'),
        files: () => ctx.documents.put(`${ctx.tenantId}/x`, 'late'),
        person: () => ctx.askHuman({ question: 'still there?' }),
      })) await act().then(() => after.push(`${name} ran`), () => after.push(`${name} refused`))
      return input
    }, { connections: ['*'] })
    const p = await miniPlatform([manual, comp], { tools: [tool] })
    await deploy(p, wf('code/slow'))
    const r = await runOnce(p, 'slow', { n: 1 })
    await sleep(600)
    expect(r.run.status).toBe('failed')
    expect(calls).toBe(1)
    expect(after).toEqual(['tool refused', 'model refused', 'connection refused', 'prompt refused', 'files refused', 'person refused'])
    const view = (await p.services.runs.get(T, r.run.id))!
    expect(JSON.stringify(view)).not.toContain('late answer')
    expect(view.events.filter((e) => e.type === 'call.tool')).toHaveLength(1)
    expect(view.reviews).toHaveLength(0)
    expect(await p.documents.list(`${T}/`)).toEqual([])
    await p.close()
  })

  it('calls the box is not waiting on fail quietly: nothing is left unhandled', async () => {
    const tool: Tool = { name: 'quick', call: () => sleep(500) }
    const comp = box(async ({ input, ctx }) => {
      const files = async () => ctx.documents.list(ctx.tenantId)
      // all started before any is waited for, so only the first failure has someone listening when they stop
      const calls = [ctx.model.generate({ model: 'fake-x', prompt: 'q' }), ctx.tools.call('quick', {}), ctx.prompt('nobody-has-this'), ctx.askHuman({ question: 'q' }), files()]
      await calls[0]
      await Promise.all(calls)
      return input
    })
    const done = box(async ({ input, ctx }) => {
      // never waited for at all: the box is over before they are
      void ctx.tools.call('quick', {})
      void ctx.model.generate({ model: 'fake-x', prompt: 'q' })
      return input
    })
    const unhandled: unknown[] = []
    const seen = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', seen)
    try {
      for (const c of [comp, done]) {
        const p = await miniPlatform([manual, c], { tools: [tool], fakeModel: (req) => stopped(req.signal!) })
        await deploy(p, wf('code/slow'))
        await runOnce(p, 'slow', { n: 1 })
        await sleep(100)
        await p.close()
      }
    } finally {
      process.off('unhandledRejection', seen)
    }
    expect(unhandled).toEqual([])
  })

  it('a retry gets its own signal, and the first try cannot write into it', async () => {
    const signals: AbortSignal[] = []
    const comp = box(async ({ input, ctx }) => {
      signals.push(ctx.signal)
      if (ctx.attempt === 1) await stopped(ctx.signal)
      return input
    })
    const p = await miniPlatform([manual, comp])
    await deploy(p, wf('code/slow', '{ timeout: 0.2, tries: 2 }'))
    const r = await runOnce(p, 'slow', { n: 1 })
    expect(r.run.status).toBe('finished')
    expect(signals.map((s) => s.aborted)).toEqual([true, true])
    expect(signals[0]).not.toBe(signals[1])
    await p.close()
  })
})

describe('outside calls honour the signal', () => {
  const stop = () => {
    const ctl = new AbortController()
    setTimeout(() => ctl.abort(new Error('stop now')), 50)
    return ctl.signal
  }
  /** A fetch that never answers, and fails the way fetch does when its signal fires. */
  const hang = async (_url: string, init: any) => stopped(init.signal) as any

  it('the model gateway: the provider is told, and there is no retry and no fallback', async () => {
    const tried: string[] = []
    let told = false
    const provider: ModelProvider = {
      name: 'p',
      supports: () => true,
      generate: (req) => {
        tried.push(req.model)
        req.signal!.addEventListener('abort', () => (told = true), { once: true })
        return stopped(req.signal!)
      },
    }
    const g = new ModelGateway([provider], async () => ({ inputPerMTok: 0, outputPerMTok: 0, fallback: 'other' }), { retries: 2, backoffMs: 1 })
    await expect(g.generate({ model: 'first', prompt: 'q', signal: stop() })).rejects.toThrow('stop now')
    expect(told).toBe(true)
    expect(tried).toEqual(['first'])
  })

  it('the retry without a refused option gets the signal too, and a stop there tries no other model', async () => {
    const sent: any[] = []
    const fetch = async (_url: string, init: any) => {
      sent.push(JSON.parse(init.body))
      if (sent.length === 1) return new Response(JSON.stringify({ error: { message: 'temperature is not supported', param: 'temperature', code: 'unsupported_parameter' } }), { status: 400 })
      return stopped(init.signal)
    }
    const provider = new OpenAICompatProvider({ baseUrl: 'http://abort-after-drop', apiKey: async () => 'k', models: () => true, fetch: fetch as any })
    const g = new ModelGateway([provider], async () => ({ inputPerMTok: 0, outputPerMTok: 0, fallback: 'other' }), { retries: 2, backoffMs: 1 })
    await expect(g.generate({ model: 'first', prompt: 'q', signal: stop() })).rejects.toThrow('stop now')
    expect(sent.map((b) => [b.model, 'temperature' in b])).toEqual([['first', true], ['first', false]])
  })

  it('the gateway stops the provider call it gave up on', async () => {
    let told = false
    const provider: ModelProvider = {
      name: 'p',
      supports: () => true,
      generate: (req) => {
        req.signal!.addEventListener('abort', () => (told = true), { once: true })
        return new Promise(() => {})
      },
    }
    await expect(new ModelGateway([provider]).generate({ model: 'm', prompt: 'q', timeoutMs: 50 })).rejects.toThrow(/timed out after 50 ms/)
    expect(told).toBe(true)
  })

  it('both model APIs and both HTTP clients end the request', async () => {
    const calls = [
      () => new AnthropicProvider({ apiKey: async () => 'k', fetch: hang }).generate({ model: 'claude-x', prompt: 'q', signal: stop() }),
      () => new OpenAICompatProvider({ baseUrl: 'http://localhost', apiKey: async () => 'k', models: () => true, fetch: hang }).generate({ model: 'm', prompt: 'q', signal: stop() }),
      () => new FetchHttp({ fetch: hang }).request({ method: 'GET', url: 'http://localhost/x', signal: stop() }),
      () => createRestHttp({ baseUrl: 'http://localhost', fetch: hang as any }).request({ method: 'GET', url: '/x', signal: stop() }),
    ]
    for (const call of calls) await expect(call()).rejects.toThrow('stop now')
  })

  it('a REST connection waiting to retry stops waiting', async () => {
    let requests = 0
    const http = createRestHttp({ baseUrl: 'http://localhost', fetch: async () => (requests++, new Response('busy', { status: 429, headers: { 'retry-after': '20' } })) })
    const started = Date.now()
    await expect(http.request({ method: 'GET', url: '/x', signal: stop() })).rejects.toThrow('stop now')
    expect(Date.now() - started).toBeLessThan(5000)
    expect(requests).toBe(1)
  })
})
