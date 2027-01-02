/**
 * Opens every screen of the console in a headless browser, against the fake data of tools/walk-server.ts, and fails on anything
 * a person would notice: a console error, a failed request, sideways scrolling, text that runs out of its box, a button or
 * link with no name, a screen that never stops loading.
 *
 *   pnpm console:walk                 all screens, 1280 and 375 wide, light and dark
 *   pnpm console:walk -- --quick      1280 wide, light only
 *   pnpm console:walk -- --combo phone-dark   one of desktop-light, desktop-dark, phone-light, phone-dark
 *   pnpm console:walk -- --shots DIR  also save a screenshot of every screen
 *   pnpm console:walk -- --desktop    the desktop app's projects mode: Projects screen, project switcher, commit and forget dialogs
 *
 * It builds the web app into .data/walk-check-dist, starts the walk server on its own port (8832 by default, never the owner's
 * 8788) with its own data folder, and calls no real model or outside system. The browser is the system Chrome or Edge
 * (`JIFFY_BROWSER` can name another executable); nothing is downloaded.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core'
import { operateRoutes, walkOperate, type Helpers } from './console-walk-operate.ts'

const args = process.argv.slice(2)
const flag = (n: string) => args.includes(`--${n}`)
const opt = (n: string, d: string) => (flag(n) ? args[args.indexOf(`--${n}`) + 1] : d)
const root = resolve(import.meta.dirname, '..')
const port = Number(opt('port', '8832'))
const base = `http://127.0.0.1:${port}`
const shots = flag('shots') ? resolve(opt('shots', '.data/walk-shots')) : null
const dist = '.data/walk-check-dist'
const dataDir = '.data/walk-check'
const desktop = flag('desktop')
if (port === 8788 || (port >= 8800 && port <= 8810) || (port >= 8840 && port <= 8849)) throw new Error(`Port ${port} belongs to another console. Pick another.`)

interface Issue { where: string; kind: string; detail: string }
const issues: Issue[] = []
const seen = new Set<string>()
const report = (where: string, kind: string, detail: string) => {
  const k = `${kind}|${detail}|${where.split(' @ ')[0]}`
  if (seen.has(k)) return
  seen.add(k)
  issues.push({ where, kind, detail })
}

/** Answers that are the right answer: a made up invitation or reset token is refused. */
let badToken = false
let refusing = false
const expectedFailure = (url: string, status: number) => (refusing && status === 400 && /\/tests(\/import)?$/.test(url)) || badToken && status >= 400 && status < 500 && /\/v1\/auth\/(invitations|reset)/.test(url)

async function findBrowser(): Promise<Browser> {
  const exe = process.env.JIFFY_BROWSER
  if (exe) return chromium.launch({ executablePath: exe })
  for (const channel of ['chrome', 'msedge']) {
    try { return await chromium.launch({ channel }) } catch { /* try the next one */ }
  }
  throw new Error('No Chrome or Edge found. Install one, or set JIFFY_BROWSER to a Chromium based executable.')
}

async function assertPortFree() {
  const busy = await fetch(`${base}/healthz`).then(() => true, () => false)
  if (busy) throw new Error(`Something already answers on ${base}. Stop it or pass --port with a free port.`)
}

function startServer(): Promise<{ proc: ChildProcess; owner: string; password: string; client: string; clientPassword: string }> {
  const build = spawnSync('pnpm', ['--filter', '@ap/console', 'exec', 'vite', 'build', '--outDir', `../../../${dist}`, '--emptyOutDir'], { cwd: root, shell: true, encoding: 'utf8' })
  if (build.status !== 0) throw new Error(`The web build failed:\n${build.stdout}\n${build.stderr}`)
  const proc = spawn('npx', ['tsx', 'tools/walk-server.ts', '--port', String(port), '--data', dataDir, '--dist', dist, '--delay', '200', ...(desktop ? ['--desktop'] : [])], { cwd: root, shell: true, stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((ok, fail) => {
    let out = ''
    const t = setTimeout(() => fail(new Error(`The walk server did not start in time:\n${out}`)), Number(process.env.JIFFY_WALK_START_MS ?? 300_000))
    const on = (b: Buffer) => {
      out += b.toString()
      const m = out.match(/Owner: (\S+) \/ (\S+)\s+Client admin: (\S+) \/ (.+?) \(workspace/)
      if (m) { clearTimeout(t); ok({ proc, owner: m[1], password: m[2], client: m[3], clientPassword: m[4] }) }
    }
    proc.stdout!.on('data', on)
    proc.stderr!.on('data', on)
    proc.on('exit', (c) => fail(new Error(`The walk server stopped (${c}):\n${out}`)))
  })
}

/** Everything wrong with the page as it stands now. */
async function inspect(page: Page, where: string) {
  // wait until nothing is loading, but not for ever: a screen that never stops is itself a finding
  const settled = await page.waitForFunction(() => !document.querySelector('.spin, [aria-busy="true"]'), undefined, { timeout: 10_000 }).then(() => true, () => false)
  if (!settled) report(where, 'never stops loading', 'a spinner is still showing after 10 seconds')
  await page.waitForTimeout(150)
  const found = await page.evaluate(() => {
    const out: { kind: string; detail: string }[] = []
    const doc = document.documentElement
    if (doc.scrollWidth > doc.clientWidth + 1) {
      const wide = [...document.querySelectorAll<HTMLElement>('body *')].filter((e) => e.getBoundingClientRect().right > doc.clientWidth + 1 && !e.closest('.scroll-x, .react-flow, .json, .diff, pre, .tabs, .palette, textarea'))
      out.push({ kind: 'sideways scrolling', detail: `page is ${doc.scrollWidth}px in a ${doc.clientWidth}px window, widest: ${wide.slice(0, 3).map((e) => `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]}`).join(', ') || 'unknown'}` })
    }
    const named = (e: Element) => (e.textContent ?? '').trim() || e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('aria-labelledby')
    for (const e of document.querySelectorAll('button, a[href]')) if (!named(e) && !e.querySelector('img[alt]')) out.push({ kind: 'control with no name', detail: e.outerHTML.slice(0, 100) })
    for (const e of document.querySelectorAll('input:not([type=hidden]), select, textarea')) {
      const i = e as HTMLInputElement
      const labelled = i.labels?.length || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || e.getAttribute('title')
      if (!labelled) out.push({ kind: 'field with no label', detail: e.outerHTML.slice(0, 100) })
    }
    // text that runs out of its own box (not inside something that scrolls on purpose)
    for (const e of document.querySelectorAll<HTMLElement>('.card *, .page-head *, .list-item *, .chip, button, td, th, .box *')) {
      if (e.closest('.scroll-x, .json, .diff, pre, textarea, .tabs, .react-flow__minimap, .react-flow__controls, .sr')) continue
      if (e.children.length === 0 && e.scrollWidth > e.clientWidth + 2 && getComputedStyle(e).overflow !== 'visible' && getComputedStyle(e).textOverflow !== 'ellipsis') out.push({ kind: 'clipped text', detail: `${e.tagName.toLowerCase()} "${(e.textContent ?? '').trim().slice(0, 50)}"` })
    }
    const small = [...document.querySelectorAll<HTMLElement>('button, a.list-item, select, input[type=text], input[type=password]')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.height < 24 })
    for (const e of small) out.push({ kind: 'tiny target', detail: `${e.tagName.toLowerCase()} "${(e.textContent ?? '').trim().slice(0, 30)}" is ${Math.round(e.getBoundingClientRect().height)}px high` })
    // text smaller than 12px is too small to read comfortably
    const seen = new Set<string>()
    for (const e of document.querySelectorAll<HTMLElement>('body *')) {
      if (e.closest('.react-flow__minimap, svg, .sr, script, style')) continue
      const own = [...e.childNodes].some((n) => n.nodeType === 3 && (n.textContent ?? '').trim())
      if (!own || e.offsetParent === null && getComputedStyle(e).position !== 'fixed') continue
      const px = parseFloat(getComputedStyle(e).fontSize)
      if (px < 12 - 0.01) { const k = `${e.tagName}${px}${(e.textContent ?? '').slice(0, 20)}`; if (!seen.has(k)) { seen.add(k); out.push({ kind: 'text under 12px', detail: `${e.tagName.toLowerCase()}.${String(e.className).split(' ')[0]} "${(e.textContent ?? '').trim().slice(0, 30)}" is ${px}px` }) } }
    }
    return out
  })
  for (const f of found) report(where, f.kind, f.detail)
}

function watch(page: Page, where: () => string) {
  // a browser confirm, alert or prompt box is outside the design and the keyboard order: use confirmDialog or Dialog instead
  page.on('dialog', (d) => { report(where(), 'native browser dialog', `${d.type()}: ${d.message().slice(0, 80)}`); void d.dismiss() })
  page.on('console', (m) => { // a failed request is reported by its own line, with its address
    if (m.type() === 'error' && !m.text().startsWith('Failed to load resource')) report(where(), 'console error', m.text().slice(0, 200)) })
  page.on('pageerror', (e) => report(where(), 'uncaught error', e.message.slice(0, 200)))
  page.on('requestfailed', (r) => { if (!r.failure()?.errorText.includes('ABORTED')) report(where(), 'request failed', `${r.method()} ${new URL(r.url()).pathname}: ${r.failure()?.errorText}`) })
  page.on('response', (r) => {
    const s = r.status()
    if (s >= 400 && !expectedFailure(r.url(), s) && r.url().startsWith(base)) report(where(), 'failed request', `${r.request().method()} ${new URL(r.url()).pathname} answered ${s}`)
  })
}

/** `workspace` empty: nothing is chosen before sign-in, as for a person who comes for the first time. */
async function signIn(page: Page, email: string, password: string, workspace: string) {
  await page.goto(base)
  if (workspace) await page.evaluate((w) => { try { localStorage.setItem('jiffy-workspace', w) } catch { /* blocked */ } }, workspace)
  await page.reload()
  await page.fill('input[type=email], input[type=text]', email)
  await page.fill('input[type=password]', password)
  await page.click('button[type=submit], button.pri')
  await page.waitForSelector('.shell', { timeout: 20_000 })
}

const api = (page: Page, path: string, workspace: string) => page.evaluate(async ([p, w]) => (await fetch(p, { headers: { 'x-tenant-id': w } })).json(), [path, workspace])

/** tsx adds a `__name` helper to functions; the ones sent to the page need it to exist there. */
const newContext = async (browser: Browser, o: Parameters<Browser['newContext']>[0]): Promise<BrowserContext> => {
  const ctx = await browser.newContext(o)
  await ctx.addInitScript('window.__name = (f) => f')
  return ctx
}

interface Combo { name: string; width: number; height: number; scheme: 'light' | 'dark' }

/** What the Operate walk (console-walk-operate.ts) borrows from this file. */
const helpers = (): Helpers => ({ base, shots, api, watch, inspect, signIn, newContext, report, refusing: (on) => { refusing = on } })

/** The moment after sign-in, before a workspace is chosen: the menu must not ask for what belongs to one (the server refuses it). */
async function walkFirstSignIn(browser: Browser, combo: Combo, creds: { owner: string; password: string }) {
  const ctx = await newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  watch(page, () => `first sign in, no workspace chosen @ ${combo.name}`)
  await signIn(page, creds.owner, creds.password, '')
  await page.waitForTimeout(1500)
  await ctx.close()
}

async function walkAgency(browser: Browser, combo: Combo, creds: { owner: string; password: string }) {
  const ctx = await newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  let where = `sign in @ ${combo.name}`
  watch(page, () => where)
  await signIn(page, creds.owner, creds.password, 'demo-shop')
  const runs: any[] = await api(page, '/v1/runs', 'demo-shop')
  const operate = await operateRoutes(page, helpers())
  const interviews: any[] = await api(page, '/api/interviews', 'demo-shop')
  const routes = [
    '/', ...(desktop ? ['/projects'] : []), '/workflows', '/design', '/workflow/order-intake-demo', '/workflow/order-intake', '/clients/demo-orders', '/ask', ...(interviews[0] ? [`/ask/${interviews[0].id}`] : []), '/blueprints',
    '/runs', ...(runs[0] ? [`/runs/${runs[0].id}`] : []), '/review', '/tests', '/deployments', '/deployments/order-intake-demo', '/schedules', '/alerts', '/cost', '/judges',
    '/proposals', '/connections', '/models', '/memory', '/knowledge', '/people', '/retention', '/settings', '/database', '/nowhere', ...operate,
  ]
  for (const r of routes) {
    where = `#${r} @ ${combo.name}`
    await page.goto(`${base}/#${r}`)
    await page.waitForSelector('.main', { timeout: 15_000 }).catch(() => report(where, 'screen did not open', 'no main area'))
    await inspect(page, where)
    if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: resolve(shots, `${combo.name}${r.replace(/[^a-z0-9]+/gi, '-')}.png`), fullPage: true }) }
  }
  await ctx.close()
}

async function walkSignedOut(browser: Browser, combo: Combo) {
  const ctx = await newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  let where = ''
  watch(page, () => where)
  for (const [name, url] of [['sign in', '/'], ['forgot', '/#/forgot'], ['reset', '/reset-password?token=walk'], ['invitation', '/accept-invite?token=walk']] as const) {
    where = `${name} page @ ${combo.name}`
    badToken = name === 'reset' || name === 'invitation'
    await page.goto(base + url)
    await page.waitForSelector('form, .card, .auth', { timeout: 15_000 }).catch(() => report(where, 'screen did not open', 'no form'))
    await inspect(page, where)
    if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: resolve(shots, `${combo.name}-${name.replace(/ /g, '-')}.png`), fullPage: true }) }
  }
  badToken = false
  await ctx.close()
}

async function walkClient(browser: Browser, combo: Combo, creds: { client: string; clientPassword: string }) {
  const ctx = await newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  let where = `client sign in @ ${combo.name}`
  watch(page, () => where)
  await signIn(page, creds.client, creds.clientPassword, 'acme-support')
  for (const r of ['/', '/runs', '/review', '/costs']) {
    where = `client #${r} @ ${combo.name}`
    await page.goto(`${base}/#${r}`)
    await page.waitForSelector('.main', { timeout: 15_000 }).catch(() => report(where, 'screen did not open', 'no main area'))
    await inspect(page, where)
  }
  await ctx.close()
}

/** Tab through the first controls of a screen: each one that takes focus must show where focus is. */
async function focusRing(page: Page, where: () => string, n: number) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
  for (let i = 0; i < n; i++) {
    await page.keyboard.press('Tab')
    const r = await page.evaluate(() => {
      const e = document.activeElement as HTMLElement | null
      if (!e || e === document.body) return null
      const cs = getComputedStyle(e)
      const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || (cs.boxShadow !== 'none' && cs.boxShadow !== '') || !!e.closest('.menu-item')
      const box = e.getBoundingClientRect()
      return { ring, visible: box.width > 0 && box.height > 0, name: e.tagName.toLowerCase() + ' "' + (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 30) + '"' }
    })
    if (r && r.visible && !r.ring) report(where(), 'no visible focus outline', r.name)
  }
}

/** Dialogs, drawers, tabs and forms: each state is opened and checked like a screen. */
async function walkInteractions(browser: Browser, combo: Combo, creds: { owner: string; password: string }) {
  const ctx = await newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  let where = `interactions @ ${combo.name}`
  page.setDefaultTimeout(6000)
  watch(page, () => where)
  await signIn(page, creds.owner, creds.password, 'demo-shop')
  const phone = combo.width < 600
  const step = async (label: string, fn: () => Promise<void>) => {
    where = `${label} @ ${combo.name}`
    try { await fn(); await inspect(page, where) } catch (e) { report(where, 'step failed', (e as Error).message.split('\n').filter((l) => l.trim()).slice(0, 6).join(' | ').slice(0, 480)) }
    if (shots) { mkdirSync(shots, { recursive: true }); await page.screenshot({ path: resolve(shots, `${combo.name}-step-${label.replace(/[^a-z0-9]+/gi, '-')}.png`) }).catch(() => undefined) }
  }
  const go = async (r: string) => { await page.goto(`${base}/#${r}`); await page.waitForSelector('.main'); await page.waitForTimeout(300) }
  const needClosed = async (what: string, sel: string) => { if (await page.locator(sel).count()) report(where, 'does not close', `${what} is still open after Esc`) }
  const menu = async () => { if (phone && !(await page.locator('.side.open').count())) { await page.click('button[aria-label="Open the menu"]'); await page.waitForSelector('.side.open') } }
  const userMenu = async (item: string) => { await menu(); await page.click('button[aria-label="Account and theme"]'); await page.click(`[role^=menuitem]:has-text("${item}")`) }

  if (phone) {
    await step('bottom bar is there', async () => { await go('/'); if (!(await page.locator('.bottombar a').count())) throw new Error('no bottom bar on a phone') })
    await step('menu open', async () => { await go('/'); await menu() })
    await step('menu closes on a scrim tap', async () => { await page.mouse.click(360, 400); await page.waitForTimeout(300); if (await page.locator('.side.open').count()) throw new Error('the menu stays open after tapping outside it') })
  } else {
    await step('rail collapses', async () => { await go('/'); await page.click('button[aria-label="Collapse the sidebar"]'); await page.waitForTimeout(300) })
    await step('rail expands again', async () => { await page.click('button[aria-label="Expand the sidebar"]'); await page.waitForTimeout(300) })
    await step('nav group collapses', async () => { await page.click('.nav-group-head:has-text("Operate")'); await page.waitForTimeout(150); await page.click('.nav-group-head:has-text("Operate")') })
  }
  await step('command palette opens with Ctrl+K', async () => { await go('/'); await page.keyboard.press('Control+k'); await page.waitForSelector('.palette-box') })
  await step('command palette finds a screen', async () => { await page.keyboard.type('review'); await page.waitForTimeout(250); if (!(await page.locator('.palette-item:has-text("Review")').count())) throw new Error('Review not offered') })
  await step('command palette runs it with Enter', async () => { await page.keyboard.press('Enter'); await page.waitForFunction(() => location.hash.startsWith('#/review'), undefined, { timeout: 3000 }) })
  await step('palette opens with slash and closes with Esc', async () => { await go('/'); await page.keyboard.press('/'); await page.waitForSelector('.palette-box'); await page.keyboard.press('Escape'); await needClosed('the palette', '.palette-box') })
  await step('shortcut help opens with ? and closes with Esc', async () => { await go('/'); await page.keyboard.press('?'); await page.waitForSelector('.modal'); await page.keyboard.press('Escape'); await needClosed('the dialog', '.modal') })
  await step('g then a goes to Ask AI', async () => { await go('/'); await page.keyboard.press('g'); await page.keyboard.press('a'); await page.waitForFunction(() => location.hash.startsWith('#/ask'), undefined, { timeout: 3000 }) })
  await step('client switcher opens', async () => { await go('/'); await menu(); await page.click('button[aria-label="Switch client workspace"]'); await page.waitForSelector('[role=menu]') })
  await step('new workspace dialog', async () => { await page.click('[role=menuitem]:has-text("New client workspace")'); await page.waitForSelector('.modal') })
  await step('new workspace, too short', async () => { await page.fill('.modal input', 'a'); if (!(await page.locator('.modal button[type=submit]').isDisabled())) throw new Error('a one letter name can be submitted') })
  await step('new workspace closes with Esc', async () => { await page.keyboard.press('Escape'); await needClosed('the dialog', '.modal') })
  await step('change password dialog', async () => { await go('/'); await page.click('button:has-text("Change the password")'); await page.waitForSelector('.modal') })
  await step('change password, short new password', async () => { await page.locator('.modal input[type=password]').nth(1).fill('short'); await page.waitForTimeout(150); if (!(await page.locator('.modal .field-error').count())) throw new Error('no message about the short password') })
  await step('change password closes with Esc', async () => { await page.keyboard.press('Escape'); await needClosed('the dialog', '.modal') })
  await step('theme menu', async () => { await page.waitForTimeout(250); await userMenu('Dark'); await page.waitForTimeout(200); await userMenu('Match my system') })
  await step('focus outline on the way through Home', async () => { await go('/'); await focusRing(page, () => where, 14) })
  await step('focus outline on the way through Ask AI', async () => { await go('/ask'); await focusRing(page, () => where, 18) })
  await step('focus outline on the way through Connections', async () => { await go('/connections'); await focusRing(page, () => where, 18) })

  // confirm dialogs: deployments and connections ask before they act, with a styled dialog
  await step('deployments: confirm before going live', async () => { await go('/deployments/order-intake-demo'); const b = page.locator('button:has-text("Make live")').first(); if (await b.count()) { await b.click(); await page.waitForSelector('.modal'); await page.keyboard.press('Escape'); await needClosed('the confirm dialog', '.modal') } })
  await step('connections: confirm before a test', async () => { await go('/connections'); await page.click('button:has-text("Test") >> nth=0'); await page.waitForSelector('.modal'); await page.keyboard.press('Escape'); await needClosed('the confirm dialog', '.modal') })

  // the client folder: drawer, code, files
  const openBox = async () => { await go('/clients/demo-orders?tab=canvas'); await page.click(`.react-flow__node >> nth=${phone ? 1 : 4}`); await page.waitForSelector('.drawer') }
  await step('client box drawer', openBox)
  await step('client drawer closes', async () => { await page.keyboard.press('Escape'); await page.waitForTimeout(300); await needClosed('the drawer', '.drawer') })
  await step('client drawer goes to the code of its step', async () => { await openBox(); await page.click('.drawer .dhead button:has-text("Code")'); await page.waitForFunction(() => location.hash.includes('tab=code')); await page.waitForSelector('.wf-text') })
  // a test run must always end in something a person can read: press Run a test and fail if no result panel appears
  const pressRunTest = async (what: string, pick?: RegExp) => {
    await page.waitForSelector('#run-test [data-testid=run-a-test]', { timeout: 20_000 })
    if (pick) {
      const value = await page.locator('#run-test select').first().evaluate((el, src) => [...(el as HTMLSelectElement).options].find((o) => new RegExp(src, 'i').test(o.text))?.value ?? '', pick.source)
      if (!value) throw new Error(`${what}: no sample matches ${pick}`)
      await page.locator('#run-test select').first().selectOption(value)
    }
    await page.click('#run-test [data-testid=run-a-test]')
    await page.waitForSelector('#run-test .result-panel, #run-test .notice.warn, #run-test .notice.bad', { timeout: 60_000 })
    const text = (await page.locator('#run-test').innerText()).replace(/\s+/g, ' ')
    if (!/Finished|Waiting for a person|Failed|Refused|did not start|taking longer/.test(text)) throw new Error(`${what}: Run a test showed no result (${text.slice(0, 160)})`)
    if (/\{"|\[object|undefined|NaN/.test(text)) throw new Error(`${what}: the result shows raw data (${text.slice(0, 160)})`)
    return text
  }
  await step('workflow page: Run a test finishes a clean order', async () => { await go('/workflow/order-intake?tab=tests'); const t = await pressRunTest('order-intake', /clean order/); if (!/Finished/.test(t)) throw new Error(`the clean order did not finish: ${t.slice(0, 200)}`) })
  await step('workflow page: the unknown product waits for a person', async () => { await go('/workflow/order-intake?tab=tests'); const t = await pressRunTest('order-intake unknown product', /unknown product goes/); if (!/Waiting for a person/.test(t) || !(await page.locator('#run-test a:has-text("Open Review")').count())) throw new Error(`expected a wait with a link to Review: ${t.slice(0, 200)}`) })
  await step('client folder: Run a test shows a result', async () => { await go('/clients/demo-orders?tab=tests'); await pressRunTest('demo-orders') })
  await step('client file view', async () => {
    await go('/clients/demo-orders?tab=code'); await page.click('.wf-files .wf-row:has-text("workflow.yaml")')
    await page.waitForSelector('.wf-text[aria-label="workflow.yaml"]')
    if (!(await page.locator('.wf-text').innerText()).trim()) throw new Error('the file is shown empty')
  })
  // forms
  await step('ask ai new interview form', async () => { await go('/ask'); await page.waitForSelector('textarea') })
  await step('schedules form', async () => { await go('/schedules') })
  await step('connections: every kind', async () => {
    await go('/connections')
    await page.click('button:has-text("Connect a system")'); await page.waitForSelector('button.pick')
    const n = await page.locator('button.pick').count()
    for (let i = 0; i < n; i++) { await page.locator('button.pick').nth(i).click(); await page.waitForTimeout(80); await inspect(page, `${where} kind ${i}`); await page.click('.modal button:has-text("Choose another")') }
    await page.keyboard.press('Escape')
  })
  await step('people invite, empty', async () => { await go('/people'); await page.click('button:has-text("Invite someone")', { timeout: 1500 }).catch(() => undefined); await page.click('button:has-text("Create the invitation")', { timeout: 1500 }).catch(() => undefined) })
  await step('people invite, bad email', async () => { await page.fill('input[placeholder="name@company.com"]', 'nope'); await page.click('button:has-text("Create the invitation")', { timeout: 1500 }).catch(() => undefined); await page.waitForTimeout(500) })
  await ctx.close()
}

/** Canvas behaviour that must not regress: fits on load, refits on resize, full screen with F and Esc, drawer inside full screen. */
async function walkCanvas(browser: Browser, creds: { owner: string; password: string }) {
  const ctx = await newContext(browser, { viewport: { width: 1280, height: 800 } })
  const page = await ctx.newPage()
  let where = 'canvas'
  watch(page, () => where)
  await signIn(page, creds.owner, creds.password, 'demo-shop')
  await page.goto(`${base}/#/workflow/order-intake-demo?tab=canvas`)
  await page.waitForSelector('.react-flow__node')
  await page.waitForTimeout(500)
  const view = () => page.evaluate(() => {
    const st = document.querySelector<HTMLElement>('.stage')!.getBoundingClientRect()
    const nodes = [...document.querySelectorAll('.react-flow__node')].map((n) => n.getBoundingClientRect())
    const zoom = Number(/scale\(([\d.]+)\)/.exec(document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform)?.[1] ?? 0)
    return { zoom, nodes: nodes.length, inside: nodes.filter((r) => r.left >= st.left - 1 && r.right <= st.right + 1 && r.top >= st.top - 1 && r.bottom <= st.bottom + 1).length, stage: { w: Math.round(st.width), h: Math.round(st.height) } }
  })
  const v = await view()
  if (v.inside !== v.nodes) report(where, 'canvas does not fit', `${v.inside} of ${v.nodes} boxes are inside the canvas on load`)
  if (v.zoom < 0.69) report(where, 'canvas too small', `zoom ${v.zoom} is below the readable minimum`)
  if (v.stage.h < 400) report(where, 'canvas too short', `${v.stage.h}px high`)
  await page.setViewportSize({ width: 900, height: 700 })
  // a slow machine can take a while to refit: wait until the picture has settled instead of for a fixed time
  await page.waitForFunction((z) => Number(/scale\(([\d.]+)\)/.exec(document.querySelector<HTMLElement>('.react-flow__viewport')!.style.transform)?.[1] ?? 0) !== z, v.zoom, { timeout: 5000 }).catch(() => undefined)
  await page.waitForTimeout(500)
  const v2 = await view()
  if (v2.inside !== v2.nodes && v2.zoom > 0.71) report(where, 'canvas does not refit', `${v2.inside} of ${v2.nodes} boxes inside after resize at zoom ${v2.zoom}`)
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.waitForTimeout(400)
  await page.click('.react-flow__node >> nth=2')
  await page.waitForSelector('.drawer')
  await page.keyboard.press('Escape')
  if (await page.locator('.drawer').count()) report(where, 'drawer stays open', 'Esc did not close the box drawer')
  await page.keyboard.press('f')
  await page.waitForTimeout(500)
  const full = await page.evaluate(() => { const s = document.querySelector<HTMLElement>('.stage')!.getBoundingClientRect(); return { w: Math.round(s.width), h: Math.round(s.height), vw: innerWidth, vh: innerHeight } })
  if (full.w !== full.vw || full.h !== full.vh) report(where, 'full screen does not fill the window', `${full.w}x${full.h} in a ${full.vw}x${full.vh} window`)
  await page.click('.react-flow__node >> nth=3')
  if (!(await page.locator('.stage .drawer').count())) report(where, 'drawer missing in full screen', 'clicking a box in full screen shows no drawer')
  await page.click('.drawer button[aria-label="Close"], .drawer button:has-text("Close")')
  await page.click('button:has-text("Exit full screen")')
  await page.waitForTimeout(300)
  if ((await view()).stage.h < 400 || (await page.evaluate(() => !!document.fullscreenElement))) report(where, 'full screen does not exit', 'the canvas stayed in full screen after Exit full screen')
  await ctx.close()
}

/** The desktop app's projects mode: the Projects screen, the project switcher, and the dialogs that name what will happen. */
async function walkDesktop(browser: Browser, combo: Combo, creds: { owner: string; password: string }) {
  const ctx = await newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  let where = `desktop @ ${combo.name}`
  page.setDefaultTimeout(6000)
  watch(page, () => where)
  await signIn(page, creds.owner, creds.password, 'demo-shop')
  const phone = combo.width < 600
  const step = async (label: string, fn: () => Promise<void>) => {
    where = `${label} @ ${combo.name}`
    try { await fn(); await inspect(page, where) } catch (e) { report(where, 'step failed', (e as Error).message.split('\n').filter((l) => l.trim()).slice(0, 6).join(' | ').slice(0, 480)) }
  }
  const go = async (r: string) => { await page.goto(`${base}/#${r}`); await page.waitForSelector('.main'); await page.waitForTimeout(400) }
  const menu = async () => { if (phone && !(await page.locator('.side.open').count())) { await page.click('button[aria-label="Open the menu"]'); await page.waitForSelector('.side.open') } }
  await step('project switcher opens', async () => { await go('/'); await menu(); await page.click('button[aria-label="Switch project"]'); await page.waitForSelector('[role=menu]'); await page.keyboard.press('Escape') })
  await step('commit dialog names what will happen', async () => {
    await go('/projects'); await page.waitForSelector('button:has-text("Commit changes")', { timeout: 30_000 })
    await page.click('.main button:has-text("Commit changes") >> nth=0'); await page.waitForSelector('.modal')
    if (!(await page.locator('.modal:has-text("This commits")').count())) throw new Error('the commit dialog does not say what it will do')
    await page.keyboard.press('Escape')
  })
  await step('forgetting a recent project asks first', async () => { await go('/projects'); await page.click('button:has-text("Remove") >> nth=0'); await page.waitForSelector('.modal'); await page.keyboard.press('Escape') })
  await ctx.close()
}

const wanted = flag('combo') ? [opt('combo', 'desktop-light')] : flag('quick') ? ['desktop-light'] : ['desktop-light', 'desktop-dark', 'phone-light', 'phone-dark']
const combos: Combo[] = [
  { name: 'desktop-light', width: 1280, height: 800, scheme: 'light' }, { name: 'desktop-dark', width: 1280, height: 800, scheme: 'dark' },
  { name: 'phone-light', width: 375, height: 740, scheme: 'light' }, { name: 'phone-dark', width: 375, height: 740, scheme: 'dark' },
].filter((c) => wanted.includes(c.name)) as Combo[]

let server: Awaited<ReturnType<typeof startServer>> | undefined
let browser: Browser | undefined
try {
  if (!existsSync(resolve(root, 'node_modules'))) throw new Error('Run pnpm install first.')
  await assertPortFree()
  server = await startServer()
  browser = await findBrowser()
  const creds = { owner: server.owner, password: server.password, client: server.client, clientPassword: server.clientPassword }
  for (const c of combos) {
    console.log(`walking ${c.name}`)
    if (desktop) {
      await walkAgency(browser, c, creds)
      await walkDesktop(browser, c, creds)
      continue
    }
    await walkSignedOut(browser, c)
    await walkFirstSignIn(browser, c, creds)
    await walkAgency(browser, c, creds)
    await walkClient(browser, c, creds)
    await walkInteractions(browser, c, creds)
    await walkOperate(browser, c, creds, helpers())
  }
  if (!desktop) {
    console.log('walking the canvas')
    await walkCanvas(browser, creds).catch((e) => report('canvas', 'walk failed', String((e as Error).message).slice(0, 160)))
  }
} finally {
  await browser?.close()
  if (server) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.proc.pid), '/T', '/F'], { shell: true })
    else server.proc.kill('SIGTERM')
  }
}

if (issues.length) {
  console.error(`\n${issues.length} problem${issues.length === 1 ? '' : 's'}:`)
  for (const i of issues) console.error(`- [${i.kind}] ${i.where}: ${i.detail}`)
  process.exit(1)
}
console.log('\nEvery screen opened without a console error, a failed request or sideways scrolling.')
process.exit(0)
