import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { createApp, createPlatform, CONNECTOR_LIBRARY, connectorLibraryText, type Platform } from '@ap/control-api'
import { buildTurnPrompt, emptySpec, generateClientFiles, newInterview, ProcessSpecSchema, specToIr } from '@ap/builder'

/** What nothing runs is not offered: review answers over WhatsApp, reading mail over IMAP, message queues, scans without OCR. */
let p: Platform

beforeAll(async () => {
  p = await createPlatform({ env: {} })
  await p.services.admin.ensureTenant('acme')
})
afterAll(async () => {
  await p.close()
})

describe('the connector library', () => {
  it('offers no WhatsApp and no reading over IMAP', () => {
    expect(CONNECTOR_LIBRARY.map((k) => k.kind)).not.toContain('whatsapp')
    const smtp = CONNECTOR_LIBRARY.find((k) => k.kind === 'smtp')!
    expect(smtp.label).toBe('Email (SMTP, sending only)')
    expect(smtp.fields.map((f) => f.key).filter((k) => k.startsWith('imap'))).toEqual([])
    expect(smtp.components).toEqual(['actions/send-email'])
    expect(connectorLibraryText()).not.toContain('take the answers')
  })

  it('says scans cannot be read unless OCR is set up', () => {
    const before = process.env.DOCLING_PYTHON
    try {
      delete process.env.DOCLING_PYTHON
      expect(connectorLibraryText()).toContain('Scans and photos cannot be read here.')
      expect(connectorLibraryText()).not.toMatch(/can take in:[^\n]*Scans and photos,/)
      process.env.DOCLING_PYTHON = 'python'
      expect(connectorLibraryText()).not.toContain('cannot be read here')
      expect(connectorLibraryText()).toContain('Scans and photos')
    } finally {
      if (before === undefined) delete process.env.DOCLING_PYTHON
      else process.env.DOCLING_PYTHON = before
    }
  })
})

describe('what the screens and the guide say Ask AI can use', () => {
  it('promises no reading of mail over IMAP', () => {
    for (const file of ['../apps/console/web/src/screens/AskAI.tsx', '../docs/README.md']) expect(readFileSync(new URL(file, import.meta.url), 'utf8')).not.toContain('IMAP')
  })
})

describe('message queues', () => {
  const queued = () => ProcessSpecSchema.parse({ ...emptySpec(), name: 'queued', trigger: { kind: 'queue' } })

  it('are not offered in the interview', () => {
    const { system } = buildTurnPrompt(newInterview({ id: 'i', client: 'acme' }), [])
    expect(system).toContain('"kind": "email|webhook|api|schedule|manual"')
    expect(system).toContain('Message queues are not available.')
  })

  it('are refused when the folder is written, while an old interview still draws', () => {
    expect(() => generateClientFiles(queued(), [])).toThrow(expect.objectContaining({ kind: 'bad_request', message: 'Message queue triggers are not available. Use a webhook.' }))
    expect(() => specToIr(queued(), [])).not.toThrow()
  })

  it('cannot be set up as a source', async () => {
    const put = (kind: string) => createApp(p, { apiKey: 'k' }).request('/v1/sources/in', { method: 'PUT', headers: { authorization: 'Bearer k', 'x-tenant-id': 'acme', 'x-role': 'agency-owner', 'content-type': 'application/json' }, body: JSON.stringify({ kind, workflow: 'order-intake' }) })
    for (const kind of ['rabbitmq', 'queue']) {
      const r = await put(kind)
      expect(r.status, kind).toBe(400)
      expect((await r.json()) as any).toMatchObject({ error: expect.stringContaining('not available') })
    }
    expect((await put('webhook')).status).toBe(200)
  })
})
