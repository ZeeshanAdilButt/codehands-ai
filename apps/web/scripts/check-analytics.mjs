// Run after building both configured bundles. Never forward browser requests to PostHog.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { serve } from './serve.mjs'

const browser = await chromium.launch({ channel: 'chrome' })
const site = await serve({ directory: fileURLToPath(new URL('../../../site/dist/', import.meta.url)) })
const app = await serve()
async function check(server, surface) {
  const page = await browser.newPage({ serviceWorkers: 'block' })
  const events = []
  let tags = 0
  const unexpected = []
  const errors = []
  page.on('pageerror', e => errors.push(e.name))
  await page.route('**/*', async route => {
    const req = route.request()
    // Enable the SDK's E2E testing option only in the intercepted local bundle.
    if (req.url().startsWith(server.url) && /\/(analytics|index-[\w-]+)\.js$/.test(req.url())) {
      const response = await route.fetch()
      const body = (await response.text()).replace('advanced_disable_flags:', 'opt_out_useragent_filter:true,advanced_disable_flags:')
      return route.fulfill({ response, body })
    }
    if (req.url().startsWith(server.url)) return route.continue()
    const url = new URL(req.url())
    if (url.origin === 'https://www.googletagmanager.com' && url.pathname === '/gtm.js') {
      tags++
      if (url.searchParams.get('id') !== 'GTM-55GFNFS8') errors.push('unexpected GTM container')
      if (req.headers().referer || req.url().includes('SECRET')) errors.push('referrer sent to GTM')
      return route.fulfill({ contentType: 'application/javascript', body: 'window.tagLoaded = true' })
    }
    if (url.origin !== 'https://us.i.posthog.com' || !url.pathname.startsWith('/e/') && !url.pathname.startsWith('/i/v0/e/')) {
      unexpected.push(url.hostname)
      return route.abort()
    }
    if (req.method() === 'POST') {
      const body = req.postData() ?? ''
      if (/SECRET|order-intake|help-center|WIDGET-9|garage B/i.test(body + req.url() + JSON.stringify(req.headers()))) errors.push('private data')
      try {
        const payload = JSON.parse(body)
        for (const event of payload.batch ?? [payload]) {
          if (!event.properties) { errors.push(Object.keys(payload).join(',')); continue }
          if (event.properties.surface !== surface || event.properties.$process_person_profile !== false) errors.push('unsafe properties')
          events.push(event.event)
        }
      } catch { errors.push('unexpected event encoding') }
    }
    return route.fulfill({ json: { status: 1 }, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } })
  })
  const box = page.getByRole('dialog', { name: 'Optional analytics' })
  const settings = page.getByRole('button', { name: 'Analytics choices' })
  const main = page.locator('main')
  const open = path => page.evaluate(hash => { location.hash = hash }, path)
  const verify = async name => {
    for (let i = 0; i < 60 && !events.includes(name) && !errors.length && !unexpected.length; i++) await page.waitForTimeout(100)
    assert.deepEqual(errors, [])
    assert.deepEqual(unexpected, [])
    assert.ok(events.includes(name), 'Missing ' + name + ' in ' + events.join(', '))
  }
  await page.goto(server.url + '?utm_source=SECRET' + (surface === 'browser' ? '#/settings' : ''))
  await box.waitFor({ timeout: 90000 })
  assert.deepEqual(unexpected, [])
  await box.getByText('Decline').click()
  await page.reload()
  await settings.waitFor()
  assert.equal(tags, 0)
  assert.equal(await box.isVisible(), false)
  assert.deepEqual(events, [])
  await settings.click()
  await box.getByText('Allow').click()
  await verify('$pageview')
  if (surface === 'browser') {
    const frame = page.frameLocator('iframe[title="Google Analytics"]')
    await frame.locator('script[src*="googletagmanager"]').waitFor({ state: 'attached', timeout: 8000 })
    assert.equal(await frame.locator('html').evaluate(() => {
      try { return !!parent.document } catch { return false }
    }), false)
  }
  if (surface === 'site') {
    for (const [selector, action] of [['a[href^="https://app.codehandsai.com"]', 'browser_app_clicked'], ['a[href$=".zip"]', 'windows_download_clicked']]) {
      await page.locator(selector).first().evaluate(a => {
        a.addEventListener('click', event => event.preventDefault(), { once: true })
        a.click()
      })
      await verify(action)
    }
    await page.locator('#runout .go').click()
    await verify('demo_started')
    await page.locator('#runout .dc-yes').click()
    await verify('demo_approved')
    await page.locator('#runout .again').click()
    await verify('demo_replayed')
    await page.locator('#runout .dc-no').click()
    await verify('demo_rejected')
    await page.locator('#sys-btn').click()
    await page.locator('#jobs button').last().click()
    await verify('example_selected')
  } else {
    await open('/')
    await main.getByRole('link', { name: 'Run a sample' }).click()
    await verify('sample_clicked')
    await page.waitForFunction(() => /waits/.test(document.querySelector('#run-test select')?.selectedOptions[0]?.label))
    await main.getByRole('button', { name: 'Run a test' }).click()
    await main.getByText('Waiting for a person at').first().waitFor()
    await verify('workflow_test_started')
    await open('/review')
    await main.getByRole('button', { name: /^Approve/ }).click()
    await verify('review_answered')
    await open('/knowledge/help-center')
    await main.getByLabel('Files to add').setInputFiles({ name: 'SECRET.md', mimeType: 'text/markdown', buffer: Buffer.from('# SECRET parking\n\nVisitors park in garage B.') })
    await verify('knowledge_document_added')
    await main.getByRole('tab', { name: 'Try a question' }).click()
    await main.getByLabel('A question, or a message a customer could send').fill('SECRET parking')
    await main.getByRole('button', { name: 'Search', exact: true }).click()
    await verify('knowledge_searched')
    await open('/settings')
  }
  await settings.click()
  await box.getByText('Decline').click()
  assert.equal(await page.locator('iframe[title="Google Analytics"]').count(), 0)
  const count = events.length
  if (surface === 'site') {
    await page.locator('#sys-btn').click()
    await page.locator('#jobs button').first().click()
  } else await open('/knowledge')
  await page.reload()
  await page.waitForTimeout(700)
  assert.equal(events.length, count)
  assert.equal(tags, surface === 'browser' ? 1 : 0)
  assert.deepEqual(errors, [])
  assert.deepEqual(unexpected, [])
  console.log(surface, 'opt-in, event filtering and opt-out passed', events.join(', '))
  await page.close()
}
try {
  await check(site, 'site')
  await check(app, 'browser')
} finally {
  await browser.close()
  await Promise.all([site.close(), app.close()])
}
