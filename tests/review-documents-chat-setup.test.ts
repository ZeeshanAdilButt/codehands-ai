import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { applyPatch, catalogOf, emptySpec, generateClientFiles, writeClientFiles, type ProcessSpec } from '@ap/builder'
import { createRegistry } from '@ap/components'
import { createPlatform, type Platform } from '@ap/control-api'
import type { ModelProvider, ModelRequest } from '@ap/ports'
import { viewFor } from '@ap/services'
import { setUpDocumentsChat } from '../apps/console/src/documents-chat.ts'

/**
 * Review of the setup of a built system's documents and chat (section 10 of the design).
 *
 * Two things are held here against what the owner is told:
 * 1. The owner corrects a decision after the system was set up once (customers must see no sources, no other product
 *    calls in). The builder says the new decision and Generate writes it into assistants.yaml. The next setup has to
 *    bring the workspace to it, or say in plain words that the assistant in the workspace is not as the file says.
 * 2. The name the builder chose for a collection is taken already by a collection a person made for staff. The setup
 *    has to keep a customer-facing assistant off it, or say that the collection was there before.
 *
 * The platform is real. Only the model is a stand-in.
 */
const T = 'review-office'
const here = dirname(fileURLToPath(import.meta.url))
const catalog = catalogOf(createRegistry())
let p: Platform
let scratch: string
let play: (req: ModelRequest) => unknown = () => ({})
const script: ModelProvider = {
  name: 'script', supports: (m) => m === 'script',
  generate: async (r) => {
    const json = play(r)
    return { text: JSON.stringify(json), json, model: r.model, provider: 'script', tokensIn: 100, tokensOut: 10, costUsd: 0.001 }
  },
}

/** A process by mail with an assistant beside it that customers of a shop ask, and that the shop's site calls. */
const SHOP = applyPatch(emptySpec(), {
  name: 'shop-mail', title: 'Shop mail', summary: 'Answers questions that come by mail.',
  trigger: { kind: 'email', description: 'A question arrives by email' },
  steps: [{ id: 'find_articles', label: 'Find the articles', kind: 'code', use: 'code/search-knowledge', config: { base: 'shop-articles' }, inputs: { question: '$.trigger.subject' } }],
  needs: { documents: true, assistant: true, api: true, why: 'The answers are in the shop articles, customers ask in their own words, and the shop site calls the assistant.' },
  knowledge: [{ name: 'shop-articles', title: 'Shop articles', why: 'Every answer comes from them.', audience: 'customers' }],
  assistants: [{
    name: 'shop-help', title: 'Shop help', why: 'Customers ask it about orders and returns.', knowledge: ['shop-articles'],
    show: { customer: 'quotes', admin: 'full' }, showWhy: 'The articles are written for customers.',
    api: true, apiWhy: 'The shop site calls it from its help page.',
  }],
})

/** The owner then says: customers must not see our texts, and nothing calls in from outside. */
const SHOP_CORRECTED = applyPatch(SHOP, {
  needs: { api: false, why: 'The answers are in the shop articles and customers ask in their own words. The owner wants no sources shown and no other product calls in.' },
  assistants: [{ name: 'shop-help', show: { customer: 'none' }, showWhy: 'The owner does not want customers to read the texts.', api: false }],
})

/** A second system whose builder picked a name that a person had used already for staff documents. */
const PRICES = applyPatch(emptySpec(), {
  name: 'price-mail', title: 'Price questions', summary: 'Answers price questions that come by mail.',
  trigger: { kind: 'email', description: 'A question arrives by email' },
  steps: [{ id: 'find_prices', label: 'Find the prices', kind: 'code', use: 'code/search-knowledge', config: { base: 'price-lists' }, inputs: { question: '$.trigger.subject' } }],
  needs: { documents: true, assistant: true, api: false, why: 'The answers are in the public price lists and customers ask in their own words.' },
  knowledge: [{ name: 'price-lists', title: 'Public price lists', why: 'Every price a customer is told comes from them.', audience: 'customers' }],
  assistants: [{
    name: 'price-help', title: 'Price help', why: 'Customers ask it what things cost.', knowledge: ['price-lists'],
    show: { customer: 'quotes', admin: 'full' }, showWhy: 'The price lists are written for customers.',
  }],
})

const generate = (spec: ProcessSpec) => writeClientFiles(scratch, spec.name!, generateClientFiles(spec, catalog).files)
const setUp = (spec: ProcessSpec) => setUpDocumentsChat(p, T, spec.name!, join(scratch, spec.name!))
/** A note of the setup that names this thing and speaks of a difference. */
const saysOf = (notes: string[] | undefined, name: string) => (notes ?? []).filter((n) => n.includes(`"${name}"`) && /differ|not as|is not what|already|before|was there|still|left as/i.test(n))

beforeAll(async () => {
  mkdirSync(join(here, '..', '.data'), { recursive: true })
  scratch = mkdtempSync(join(here, '..', '.data', 'rev-'))
  p = await createPlatform({ extraProviders: [script], worker: { retryInMs: 0 } })
  await p.services.admin.ensureTenant(T, 'Review office')
}, 120000)
afterAll(async () => {
  await p.close()
  rmSync(scratch, { recursive: true, force: true })
})

describe('the owner corrects what customers see and the routes for other products after the first setup', () => {
  it('the first setup makes the assistant as the spec says: quotes for customers, routes on', async () => {
    generate(SHOP)
    const r = (await setUp(SHOP))!
    expect(r.assistants.made).toEqual(['shop-help'])
    expect(await p.assistants.get(T, 'shop-help')).toMatchObject({ settings: { show: { customer: 'quotes' }, api: true } })
  })

  it('Generate writes the corrected decision into assistants.yaml', () => {
    const files = Object.fromEntries(generateClientFiles(SHOP_CORRECTED, catalog).files.map((f) => [f.path, f.content]))
    generate(SHOP_CORRECTED)
    expect(files['assistants.yaml']).toContain('customer: none')
    expect(files['assistants.yaml']).toContain('api: false')
    expect(files['README.md']).toContain('Customers see no sources.')
    expect(files['README.md']).not.toContain('Other products may reach it with a key.')
  })

  it('after the next setup customers see no sources, or the setup says that the assistant is not as the file says', async () => {
    const r = await setUp(SHOP_CORRECTED)
    const saved = await p.assistants.get(T, 'shop-help')
    const told = saysOf(r?.notes, 'shop-help')
    expect(saved.settings.show.customer === 'none' || told.length > 0, `customers still see "${saved.settings.show.customer}" and the setup said only: ${JSON.stringify(r?.notes)}`).toBe(true)
  })

  it('after the next setup no other product reaches the assistant, or the setup says that the route is still open', async () => {
    const r = await setUp(SHOP_CORRECTED)
    const saved = await p.assistants.get(T, 'shop-help')
    const told = saysOf(r?.notes, 'shop-help')
    expect(saved.settings.api === false || told.length > 0, `api is still ${saved.settings.api} and the setup said only: ${JSON.stringify(r?.notes)}`).toBe(true)
  })

  it('a customer who asks after the correction is not shown the passage', async () => {
    await p.knowledge.add(T, 'shop-articles', { id: 'returns', title: 'Returns', data: 'A parcel can be sent back within 30 days.' }, 'dana')
    await p.assistants.update(T, 'shop-help', { settings: { model: 'script', followUps: 'as-is' } }, 'dana')
    play = () => ({ action: 'answer', answer: 'Yes, see [1].', cites: [1], found: true })
    const r = await p.assistants.ask(T, 'shop-help', { message: 'Can I send a parcel back?', by: 'visitor' })
    expect(r.turn.status).toBe('done')
    const view = viewFor((await p.assistants.get(T, 'shop-help')).settings, 'customer', r.turn)
    expect(JSON.stringify(view)).not.toContain('within 30 days')
  })
})

describe('the owner takes the assistant out after it was made', () => {
  const GONE = applyPatch(SHOP_CORRECTED, { needs: { assistant: false, why: 'The answers are in the shop articles. Questions come by mail only, nobody chats.' }, assistants: [{ name: 'shop-help', remove: true }] })

  it('the next setup removes it, or says that an assistant this folder made is still in the workspace', async () => {
    const report = generate(GONE)
    expect(report.removed).toEqual(['assistants.yaml'])
    const r = await setUp(GONE)
    const still = (await p.assistants.list(T)).some((a) => a.name === 'shop-help')
    const told = saysOf(r?.notes, 'shop-help')
    expect(!still || told.length > 0, `the assistant is still there and the setup said only: ${JSON.stringify(r?.notes)}`).toBe(true)
  })
})

describe('the name the builder chose for a collection is taken by a collection of staff documents', () => {
  it('a customer-facing assistant is not put on it, or the setup says that the collection was there before', async () => {
    // a person made this one earlier, for builders only, and put an internal document in it
    await p.knowledge.create(T, { name: 'price-lists', title: 'Internal price lists', access: { readers: 'builders' } }, 'dana')
    await p.knowledge.add(T, 'price-lists', { id: 'margins', title: 'Margins', data: 'Our margin on the Model 7 pump is 61 percent.' }, 'dana')

    generate(PRICES)
    const r = (await setUp(PRICES))!
    expect(r.collections.there).toEqual(['price-lists'])
    const made = (await p.assistants.list(T)).find((a) => a.name === 'price-help')
    const onIt = !!made?.settings.knowledge.includes('price-lists')
    const told = saysOf(r.notes, 'price-lists')
    expect(!onIt || told.length > 0, `price-help reads the staff collection, shows customers ${made?.settings.show.customer}, and the setup said only: ${JSON.stringify(r.notes)}`).toBe(true)
  })

  it('a customer who asks is not shown a passage of the staff document', async () => {
    const made = (await p.assistants.list(T)).find((a) => a.name === 'price-help')
    if (!made) return
    await p.assistants.update(T, 'price-help', { settings: { model: 'script', followUps: 'as-is' } }, 'dana')
    play = () => ({ action: 'answer', answer: 'See [1].', cites: [1], found: true })
    const r = await p.assistants.ask(T, 'price-help', { message: 'What is the margin on the Model 7 pump?', by: 'visitor' })
    expect(r.turn.status).toBe('done')
    const view = viewFor((await p.assistants.get(T, 'price-help')).settings, 'customer', r.turn)
    expect(JSON.stringify(view)).not.toContain('61 percent')
  })
})
