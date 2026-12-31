/**
 * Walks through the built browser version in Chrome, and stops at the first thing that is wrong. Any browser error counts,
 * and so does a call to an address outside the page. The AI providers are played by this script: no key is real, nothing is paid.
 *
 *   pnpm --filter @ap/web build && node apps/web/scripts/walk.mjs [folder for the pictures]
 */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import { serve } from './serve.mjs'

const out = process.argv[2]
if (out) mkdirSync(out, { recursive: true })
const KEY = 'sk-ant-not-a-real-key-0000'
const SAMPLE = 'Blueprint sample: unknown product goes to the order desk and waits'

const site = await serve()
const browser = await chromium.launch({ channel: 'chrome' })
const wrong = []
const asked = []

const REPLY = {
  say: 'I started from the order intake workflow. Nothing else is needed.', spec_patch: {}, questions: [], ready: true,
  checklist: Object.fromEntries(['trigger', 'inputs', 'systems', 'decisions', 'review', 'outputs', 'failures'].map((t) => [t, { status: 'known' }])),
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
    wrong.push(`a call to ${r.url()}`)
    return route.abort()
  })
  return context
}
async function tab(context) {
  const page = await context.newPage()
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

  await page.reload()
  await ready(page)
  await sees(page, 'I started from the order intake workflow.')
  step('the conversation is still there after a reload')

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
