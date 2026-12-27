import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { AnthropicProvider, FakeProvider, ModelGateway, OpenAICompatProvider } from '@ap/adapters'
import { defineComponent, library } from '@ap/components'
import type { ComponentDef } from '@ap/core'
import type { ModelRequest } from '@ap/ports'
import { deploy, miniPlatform, runOnce, T } from './helpers.ts'

const sample = (path: string) => new Uint8Array(readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url))))
const photo = sample('fixtures/documents/po-3107-scan.jpg')
const readFile = (library as ComponentDef[]).find((c) => c.name === 'agents/read-file')!

/** The step alone, with what the text tool finds and what the model answers. */
async function read(input: { filename: string; contentType: string }, found: object | undefined, answer: (req: ModelRequest) => unknown = () => { throw new Error('no model may be asked') }) {
  const asked: ModelRequest[] = []
  const ctx = {
    feedback: [],
    tools: { call: async () => { if (!found) throw new Error('the text tool may not be asked'); return found } },
    model: { generate: async (r: ModelRequest) => { asked.push(r); return { json: answer(r) } } },
  }
  const out = await readFile.run({ input: readFile.input.parse({ ref: 't1/x', ...input }), config: readFile.config.parse({ model: 'claude-haiku-5-5' }), ctx } as any) as any
  return { out: readFile.output.parse(out) as any, asked }
}
const pdf = { filename: 'a.pdf', contentType: 'application/octet-stream' }
const long = 'Purchase order PO-1, 500 pieces of BOLT-M8 at 0.12 each'
const wanted = (r: ModelRequest) => Object.keys((r.schema as any).properties)

describe('agents/read-file', () => {
  it('asks no model for a file with text in it', async () => {
    expect((await read(pdf, { text: long, pages: 1, reader: 'pdfjs' })).out).toMatchObject({ text: long, readable: true, readByAi: false, reader: 'pdfjs' })
    // a short text file or sheet is complete as it is
    expect((await read({ filename: 'a.csv', contentType: 'text/csv' }, { text: 'a,1' })).out).toMatchObject({ text: 'a,1', readByAi: false })
  })

  it('asks only for the pages without text and keeps the others as they are', async () => {
    const found = { text: [long, '', 'Scanned with CamScanner', long].join('\n\f\n'), pages: 4, warnings: ['page 2 has no text layer (a scan?). An OCR reader is needed for it.', 'other'] }
    const { out, asked } = await read(pdf, found, () => ({ page_2: 'two', page_3: 'three [unreadable]' }))
    expect(asked.map(wanted)).toEqual([['page_2', 'page_3']])
    expect(out.text.split('\n\f\n')).toEqual([long, 'two', 'three [unreadable]', long])
    expect(out).toMatchObject({ readable: true, readByAi: true })
    expect(out.warnings).toEqual(['other', expect.stringMatching(/^Page 2, 3 .*read by AI/), expect.stringContaining('[unreadable]')])
  })

  it('asks for a long scan in parts, and never loses a page the model left out', async () => {
    const found = { text: Array(23).fill('').join('\n\f\n'), pages: 23 }
    const { asked } = await read(pdf, found, (r) => Object.fromEntries(wanted(r).map((k) => [k, k])))
    expect(asked.map((r) => wanted(r).length)).toEqual([10, 10, 3])
    await expect(read(pdf, found, () => ({ page_1: 'only this' }))).rejects.toThrow(/every page/)
  })

  it('keeps a short page the model finds nothing on, and says when there is nothing at all', async () => {
    expect((await read(pdf, { text: 'Thank you', pages: 1 }, () => ({ page_1: '' }))).out).toMatchObject({ text: 'Thank you', readable: true })
    expect((await read(pdf, { text: '', pages: 1 }, () => ({ page_1: '[unreadable]' }))).out).toMatchObject({ readable: false })
    expect((await read({ filename: 'a.tiff', contentType: 'image/tiff' }, undefined)).out).toMatchObject({ readable: false, warnings: [expect.stringContaining('JPEG')] })
  })

  it('reads a photo in a run: the model gets the file, the record only its storage key, and another workspace stays closed', async () => {
    const start = defineComponent({ kind: 'trigger', name: 'triggers/file', config: z.object({}), input: z.object({ ref: z.string() }), output: z.object({ ref: z.string() }), run: async ({ input }) => input })
    const got: ModelRequest[] = []
    const p = await miniPlatform([start, readFile], { fakeModel: (r) => { got.push(r); return { page_1: 'PO-3107' } } })
    try {
      await p.documents.put(`${T}/scan.jpg`, photo)
      await p.documents.put('t2/scan.jpg', photo)
      await deploy(p, `
workflow: scans
nodes:
  start: { use: triggers/file }
  read: { use: agents/read-file, config: { model: fake-fast, tries: 1 }, in: { ref: $.trigger.ref, filename: scan.jpg, contentType: image/jpeg } }
edges: [start -> read]
`)
      const run = await runOnce(p, 'scans', { ref: `${T}/scan.jpg` }) as any
      expect(run.run.status).toBe('finished')
      expect(got[0]!.files![0]!.data).toHaveLength(photo.length)
      const [call] = await p.root.query(`select data from events where run_id = $1 and type = 'call.model'`, [run.run.id])
      expect(call.data.input.files).toEqual([{ ref: `${T}/scan.jpg`, filename: 'scan.jpg' }])
      expect(((await runOnce(p, 'scans', { ref: 't2/scan.jpg' })) as any).run.status).toBe('failed')
      expect(got).toHaveLength(1)
    } finally {
      await p.close()
    }
  }, 60_000)
})

describe('files in a model request', () => {
  const files = [{ ref: 'x', filename: 'wrong-name.png', data: photo }]
  it('go to Claude before the question, with the type the file really has', async () => {
    let body: any
    const claude = new AnthropicProvider({ apiKey: async () => 'k', fetch: (async (_: string, init: any) => { body = JSON.parse(init.body); return { status: 200, text: async () => JSON.stringify({ content: [{ type: 'text', text: 'ok' }] }) } }) as any })
    await claude.generate({ model: 'claude-haiku-5-5', prompt: 'Copy it', files })
    expect(body.messages[0].content).toEqual([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: Buffer.from(photo).toString('base64') } }, { type: 'text', text: 'Copy it' }])
    await expect(claude.generate({ model: 'claude-haiku-5-5', prompt: 'x', files: [{ ref: 'x', filename: 'a.zip', data: new Uint8Array([80, 75]) }] })).rejects.toThrow(/a\.zip is not a PDF/)
  })

  it('are never left out quietly: a model that cannot take them is not asked', async () => {
    const blind = new OpenAICompatProvider({ baseUrl: 'http://127.0.0.1:1', apiKey: async () => 'k', models: (m) => m.startsWith('gpt'), fetch: (async () => { throw new Error('was called') }) as any })
    const gateway = new ModelGateway([blind, new FakeProvider(() => 'ok')])
    await expect(gateway.generate({ model: 'gpt-5', prompt: 'x', files })).rejects.toThrow(/gpt-5 cannot read files here/)
    expect(await gateway.generate({ model: 'gpt-5', policy: { strategy: 'fallback', models: ['gpt-5', 'fake-fast'] }, prompt: 'x', files })).toMatchObject({ text: 'ok', model: 'fake-fast' })
  })
})
