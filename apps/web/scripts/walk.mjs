/**
 * Walks through the built browser version in Chrome, and stops at the first thing that is wrong. Any browser error counts,
 * and so does a call to an address outside the page. The AI providers are played by this script: no key is real, nothing is paid.
 *
 *   pnpm --filter @ap/web build && node apps/web/scripts/walk.mjs [folder for the pictures]
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { chromium } from 'playwright-core'
import { serve } from './serve.mjs'

const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })
const KEY = 'sk-ant-not-a-real-key-0000'
const SAMPLE = 'Blueprint sample: unknown product goes to the order desk and waits'

const file = (path, mimeType) => ({ name: basename(path), mimeType, buffer: readFileSync(new URL(`../../../${path}`, import.meta.url)) })

// a host that sends no headers of ours has to work too: node walk.mjs <folder> plain
// and the published one is walked with its address: node walk.mjs <folder> https://app.codehandsai.com/
const live = process.argv[3]?.startsWith('https://')
const site = live ? { url: process.argv[3], close: async () => {} } : await serve({ headers: process.argv[3] !== 'plain' })
const browser = await chromium.launch({ channel: 'chrome' })
const wrong = []
const asked = []

const REPLY = {
  say: 'I started from the order intake workflow. Nothing else is needed.', spec_patch: {}, questions: [], ready: true,
  checklist: Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known' }])),
}
/** Plays an embedding model: texts with the same words get vectors that lie close together. */
function wordsAsVector(text) {
  const v = Array(256).fill(0)
  for (const w of text.toLowerCase().match(/[a-z]{4,}/g) ?? []) v[[...w.slice(0, 4)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 256, 7)]++
  return v
}
async function visitor(viewport = { width: 1440, height: 900 }) {
  const context = await browser.newContext({ viewport })
  await context.route((u) => u.origin !== new URL(site.url).origin, async (route) => {
    const r = route.request()
    const url = new URL(r.url())
    asked.push({ method: r.method(), url: r.url(), headers: await r.allHeaders() })
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
    if (url.host === 'api.anthropic.com' && url.pathname === '/v1/models') return route.fulfill({ headers, json: { data: [] } })
    if (url.host === 'api.anthropic.com' && url.pathname === '/v1/messages') return route.fulfill({ headers, json: { content: [{ type: 'text', text: JSON.stringify(REPLY) }], usage: { input_tokens: 10, output_tokens: 10 } } })
    if (url.host === 'api.openai.com' && url.pathname === '/v1/models') return route.fulfill({ headers, json: { data: [] } })
    if (url.host === 'api.openai.com' && url.pathname === '/v1/embeddings') return route.fulfill({ headers, json: { data: r.postDataJSON().input.map((t, index) => ({ index, embedding: wordsAsVector(t) })), usage: { total_tokens: 1 } } })
    wrong.push(`a call to ${r.url()}`)
    return route.abort()
  })
  return context
}
async function tab(context) {
  const page = await context.newPage()
  // the answers of the server in the worker are messages, not requests, so they are looked at here
  await page.exposeFunction('refused', (what, status) => { console.log(`    ${status} for ${what}`); if (status >= 500) wrong.push(`${status} for ${what}`) })
  await page.addInitScript(() => {
    const asked = new Map()
    globalThis.Worker = class extends Worker {
      constructor(...a) {
        super(...a)
        this.addEventListener('message', ({ data: d }) => { if (d.kind === 'answer' && d.status >= 400) refused(`${asked.get(d.id)}: ${new TextDecoder().decode(d.body).slice(0, 200)}`, d.status); if (d.kind === 'trouble') refused(d.message, 500) })
      }
      postMessage(m, ...more) {
        if (m?.id !== undefined) asked.set(m.id, `${m.method} ${m.url}`)
        super.postMessage(m, ...more)
      }
    }
  })
  page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') wrong.push(`console ${m.type()}: ${m.text()}`) })
  page.on('pageerror', (e) => wrong.push(`page error: ${e.message}`))
  // the check of a key reads the status and drops the rest of the answer, which Chrome reports as aborted
  page.on('requestfailed', (r) => r.url().endsWith('/v1/models') || wrong.push(`request failed: ${r.url()} ${r.failure()?.errorText}`))
  page.on('response', (r) => { if (r.status() >= 400) wrong.push(`${r.status()} from ${r.url()}`) })
  return page
}
const ready = (page) => page.waitForFunction(() => performance.getEntriesByName('codehands-ready').length > 0, null, { timeout: 90_000 })
const took = (page) => page.evaluate(() => Math.round(performance.getEntriesByName('codehands-ready')[0].startTime))
const open = async (page, address) => { await page.evaluate((a) => { location.hash = a }, address) }
const picture = async (page, name) => { if (out) { await page.waitForTimeout(400); await page.screenshot({ path: join(out, `${name}.png`) }) } }
const step = (text) => { assert.deepEqual(wrong, [], `after: ${text}`); console.log('ok ', text) }
const main = (page) => page.locator('main')
const sees = (page, text) => main(page).getByText(text).first().waitFor({ timeout: 30_000 })

try {
  const me = await visitor()
  const page = await tab(me)
  await page.goto(site.url)
  await ready(page)
  await main(page).getByRole('heading').first().waitFor()
  console.log(`    first start ${await took(page)} ms`)
  await picture(page, 'home')
  step('the first visit shows Home')
  await main(page).getByRole('link', { name: 'Run a sample' }).click()
  await page.getByLabel('Sample').waitFor()
  await page.waitForFunction(() => /waits/.test(document.querySelector('#run-test select')?.selectedOptions[0]?.label))
  step('the first button goes to a sample that stops for a person')

  await open(page, '/workflow/order-intake')
  await sees(page, 'order-intake')
  await page.waitForTimeout(1500)
  await picture(page, 'workflow')
  await open(page, '/workflow/order-intake?test=1')
  await page.getByLabel('Sample').selectOption({ label: SAMPLE })
  await main(page).getByRole('button', { name: 'Run a test' }).click()
  await sees(page, 'Waiting for a person at')
  await picture(page, 'run-waits')
  step('the sample order runs and stops for a person')

  await page.reload()
  await ready(page)
  console.log(`    later start ${await took(page)} ms`)
  await open(page, '/review')
  await sees(page, 'The product WIDGET-9 is not known.')
  await picture(page, 'review')
  step('after a reload it still waits in Review')

  const second = await tab(me)
  await second.goto(site.url)
  await second.getByText('open in another tab').first().waitFor({ timeout: 20_000 })
  await picture(second, 'second-tab')
  await second.close()
  step('a second tab says it is open elsewhere')

  const run = await main(page).getByRole('link', { name: 'open the run' }).getAttribute('href')
  await main(page).getByRole('button', { name: /^Approve/ }).click()
  await page.waitForTimeout(1500)
  await picture(page, 'answered')
  await open(page, run.slice(1))
  await sees(page, /Finished|finished|Succeeded/)
  await picture(page, 'finished')
  step('the answer is taken and the run finishes')

  await page.reload()
  await ready(page)
  await sees(page, /Finished|finished|Succeeded/)
  step('the finished run is still there after a reload')

  await open(page, '/knowledge/help-center')
  await main(page).getByText('Reset your password').first().waitFor()
  await main(page).getByLabel('Files to add').setInputFiles([
    { name: 'parking.md', mimeType: 'text/markdown', buffer: Buffer.from('# Visitor parking\n\nVisitors park in garage B. The gate code is on the invitation.\n') },
    file('blueprints/nordline-intake/fixtures/hartmann-hh-8907.pdf', 'application/pdf'),
    file('fixtures/documents/po-3107.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
    { ...file('fixtures/documents/po-3107.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'), name: 'sheet-of-3107.xlsx' },
  ])
  for (const name of ['Visitor parking', /hartmann/i, /po-3107/i, /sheet.of.3107/i]) await sees(page, name)
  await picture(page, 'knowledge')
  await main(page).getByRole('tab', { name: 'Try a question' }).click()
  for (const [question, answer] of [['Where do visitors park?', 'garage B'], ['Hartmann HH-8907', 'HH-KAB-15'], ['PO-3107', /PO-3107/]]) {
    await main(page).getByLabel('A question, or a message a customer could send').fill(question)
    await main(page).getByRole('button', { name: 'Search', exact: true }).click()
    await sees(page, answer)
  }
  await picture(page, 'knowledge-question')
  step('a text, a PDF, a Word file and an Excel file are read and found again in Knowledge')

  await open(page, '/workflow/support-ticket-triage?test=1')
  await page.getByLabel('Sample').selectOption({ label: 'Blueprint sample: a password question gets a suggested reply' })
  await main(page).getByRole('button', { name: 'Run a test' }).click()
  await sees(page, /^Finished/)
  await main(page).getByRole('link', { name: /run/i }).last().click()
  await main(page).getByText('Search your documents').first().click()
  await sees(page, 'Reset your password')
  await picture(page, 'ticket-passages')
  step('a support ticket is answered from the documents, and the run shows the passages')

  await open(page, '/workflow/document-intake?test=1')
  await main(page).getByRole('heading', { name: 'document-intake' }).waitFor()
  await main(page).getByRole('button', { name: 'Run a test' }).click()
  await sees(page, /^(Finished|Waiting for a person at)/)
  await picture(page, 'document-intake')
  step('the sample that reads documents runs')

  assert.deepEqual(asked, [], 'nothing was sent anywhere before a key was saved')
  await open(page, '/ask')
  await sees(page, 'Nothing is ready yet.')
  await picture(page, 'ask-needs-key')
  await main(page).getByRole('link', { name: 'AI settings' }).first().click()
  await main(page).getByLabel('API key', { exact: true }).fill(KEY)
  await main(page).getByRole('button', { name: 'Save' }).click()
  await sees(page, /Key found \(ends 0000\)/)
  await picture(page, 'key-saved')
  assert.ok(!(await main(page).innerText()).includes(KEY), 'the key is never shown again')
  step('AI settings take a key')

  await open(page, '/ask')
  await main(page).getByLabel('What work should run by itself?').fill('Orders arrive by email. Someone checks them and types them into our ERP.')
  await main(page).getByRole('button', { name: 'Start', exact: true }).click()
  await sees(page, 'I started from the order intake workflow.')
  await picture(page, 'ask-answer')
  for (const a of asked) {
    assert.equal(new URL(a.url).host, 'api.anthropic.com')
    assert.equal(a.headers['anthropic-dangerous-direct-browser-access'], 'true')
    assert.equal(a.headers['x-api-key'], KEY)
    assert.equal(a.headers.cookie, undefined)
  }
  assert.ok(asked.some((a) => a.url.endsWith('/v1/messages')))
  step('Ask AI answers with that key, and it went to that provider only')

  asked.length = 0
  await open(page, '/settings')
  await main(page).getByLabel('AI provider').selectOption('openai')
  await main(page).getByLabel('API key', { exact: true }).fill('sk-not-a-real-key-1111')
  await main(page).getByRole('button', { name: 'Save' }).click()
  await main(page).getByText('OpenAI', { exact: true }).last().waitFor()
  await open(page, '/knowledge/help-center')
  await main(page).getByRole('tab', { name: 'Settings' }).click()
  await main(page).getByLabel('Embedding model').selectOption({ index: 1 })
  await main(page).getByRole('button', { name: 'Save' }).click()
  await page.getByText('Saved. The next search uses it.').waitFor()
  await main(page).getByText(/Preparing search by meaning/).waitFor({ state: 'hidden' })
  await page.waitForTimeout(500)
  await main(page).getByRole('tab', { name: 'Try a question' }).click()
  await main(page).getByLabel('Meaning').check()
  await main(page).getByLabel('A question, or a message a customer could send').fill('Where do visitors park?')
  await main(page).getByRole('button', { name: 'Search', exact: true }).click()
  await sees(page, /Meaning: \d/)
  await picture(page, 'knowledge-meaning')
  assert.ok(asked.some((a) => a.url === 'https://api.openai.com/v1/embeddings' && a.headers.authorization === 'Bearer sk-not-a-real-key-1111'))
  assert.ok(asked.every((a) => new URL(a.url).host === (a.headers['x-api-key'] ? 'api.anthropic.com' : 'api.openai.com')), 'each key went to its own provider')
  step('Knowledge searches by meaning with an OpenAI key')

  await open(page, '/ask')
  await main(page).getByRole('link', { name: /order-intake-from-email|Order intake from email/ }).first().click()
  await page.reload()
  await ready(page)
  await sees(page, 'I started from the order intake workflow.')
  step('the conversation is still there after a reload')

  await main(page).getByRole('button', { name: 'Write the workflow' }).click()
  await page.getByRole('button', { name: 'Write it anyway' }).click()
  await page.getByText(/^Wrote \d+ files/).first().waitFor()
  await picture(page, 'written-files')
  await open(page, '/clients/order-intake-from-email')
  await page.waitForTimeout(1500)
  await picture(page, 'written')
  await main(page).getByRole('tab', { name: 'Code' }).click()
  await page.waitForTimeout(1500)
  await picture(page, 'written-code')
  await main(page).getByRole('tab', { name: 'Tests' }).click()
  await main(page).getByRole('button', { name: 'Run a test' }).click()
  await sees(page, /^(Finished|Waiting for a person at)/)
  step('Ask AI writes the workflow, and it runs')

  for (const at of ['/', '/runs', '/review', '/workflows', '/blueprints', '/playground', '/prompts', '/data', '/knowledge', '/assistants', '/customers', '/api-keys', '/deployments', '/tests', '/judges', '/feedback', '/proposals', '/schedules', '/alerts', '/cost', '/setup', '/models', '/memory', '/retention', '/connections', '/database', '/people', '/security', '/projects']) {
    await open(page, at)
    await page.waitForTimeout(700)
    const text = await main(page).innerText()
    assert.ok(text.length > 40 && !/There is no screen here|went wrong/.test(text), `${at} shows: ${text.slice(0, 200)}`)
  }
  step('every screen opens')

  await page.getByRole('button', { name: 'Switch client workspace' }).click()
  await page.getByRole('menuitem', { name: /New client workspace/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox').first().fill('Second Client')
  await dialog.getByRole('button', { name: /Create|Add|Make/ }).click()
  await page.getByRole('button', { name: 'Switch client workspace' }).getByText('Second Client').waitFor()
  await open(page, '/runs')
  await page.waitForTimeout(1500)
  assert.ok(!/order-intake|PO-2210/.test(await main(page).innerText()), 'a second workspace does not see the runs of the first')
  await open(page, '/')
  await page.waitForTimeout(1000)
  await picture(page, 'second-workspace')
  step('a second workspace is empty and apart')

  await page.getByRole('button', { name: 'Account and theme' }).click()
  await page.getByRole('menuitem', { name: 'Start over' }).click()
  await picture(page, 'start-over')
  await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Delete everything' }).click()])
  await ready(page)
  await open(page, '/runs')
  await page.waitForTimeout(1500)
  const runs = await main(page).innerText()
  await open(page, '/settings')
  await sees(page, 'Your API key')
  assert.ok(!/key saved|Saved keys/.test(await main(page).innerText()), 'the key is gone')
  assert.ok(!/order-intake/.test(runs), 'the runs are gone')
  step('Start over deletes everything')
  await me.close()

  const phone = await visitor({ width: 390, height: 844 })
  const small = await tab(phone)
  await small.goto(site.url)
  await ready(small)
  await main(small).getByRole('heading').first().waitFor()
  await picture(small, 'phone-home')
  await open(small, '/workflow/order-intake?test=1')
  await small.getByLabel('Sample').selectOption({ label: SAMPLE })
  await main(small).getByRole('button', { name: 'Run a test' }).click()
  await sees(small, 'Waiting for a person at')
  await picture(small, 'phone-run')
  await open(small, '/review')
  await small.waitForTimeout(2000)
  await picture(small, 'phone-review')
  await open(small, '/settings')
  await sees(small, 'Your API key')
  await picture(small, 'phone-settings')
  assert.ok(await small.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'nothing is wider than the phone')
  step('it works at the size of a phone')
  console.log('everything passed')
} catch (e) {
  for (const c of browser.contexts()) for (const p of c.pages()) { console.log(p.url(), '\n', (await p.locator('body').innerText().catch(() => '')).slice(0, 1500)); await picture(p, 'failed').catch(() => {}) }
  console.error(e.message, wrong)
  process.exitCode = 1
} finally {
  await browser.close()
  await site.close()
}
