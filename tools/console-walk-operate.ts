/**
 * The Operate screens in the console walk: runs, review, tests, deployments, schedules, alerts, cost, judges, proposals, models,
 * memory and blueprints, at their busiest (tools/walk-operate.ts makes the data). `operateRoutes` lists the addresses to open and
 * `walkOperate` clicks through filters, tabs, keyboard shortcuts and confirmations. Both use the helpers of console-walk.ts.
 */
import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Browser, BrowserContext, Page } from 'playwright-core'

export interface Combo { name: string; width: number; height: number; scheme: 'light' | 'dark' }
export interface Helpers {
  base: string
  shots: string | null
  api: (page: Page, path: string, workspace: string) => Promise<any>
  watch: (page: Page, where: () => string) => void
  inspect: (page: Page, where: string) => Promise<void>
  signIn: (page: Page, email: string, password: string, workspace: string) => Promise<void>
  newContext: (browser: Browser, o: Parameters<Browser['newContext']>[0]) => Promise<BrowserContext>
  report: (where: string, kind: string, detail: string) => void
  /** While on, a refused test case (400) is the right answer. */
  refusing: (on: boolean) => void
}

const W = 'demo-shop'

/** Addresses of the Operate screens with filters, tabs and a run of every status. */
export async function operateRoutes(page: Page, h: Helpers): Promise<string[]> {
  const one = async (q: string) => (await h.api(page, `/v1/run-list?${q}&limit=1`, W)).items?.[0]?.id as string | undefined
  const [failed, waiting, running, finished, cancelled] = await Promise.all(['failed', 'waiting', 'running', 'finished', 'cancelled'].map((x) => one(`status=${x}&workflow=order-intake&mode=live`)))
  const replay = await one('mode=replay')
  const withRuns = [failed, waiting, running, finished, cancelled, replay].filter(Boolean) as string[]
  return [
    '/runs?status=failed', '/runs?status=waiting', '/runs?q=zzz-nothing-matches', '/runs?range=24h&sort=cost', '/runs?replays=1&o=50', '/runs?customer=acme&trigger=email',
    ...withRuns.map((r) => `/runs/${r}`), ...(failed ? [`/runs/${failed}?box=read`] : []), ...(finished ? [`/runs/${finished}?box=read`, `/playground?run=${finished}&workflow=order-intake`] : []),
    '/tests?workflow=order-intake', '/deployments/order-intake', '/memory', '/blueprints?q=invoice', '/blueprints?q=zzzz-nothing',
  ]
}

/** Click through the Operate screens. Each step is checked like a screen; what must close with Esc is checked to close. */
export async function walkOperate(browser: Browser, combo: Combo, creds: { owner: string; password: string }, h: Helpers) {
  const ctx = await h.newContext(browser, { viewport: { width: combo.width, height: combo.height }, colorScheme: combo.scheme })
  const page = await ctx.newPage()
  let where = `operate @ ${combo.name}`
  page.setDefaultTimeout(6000)
  h.watch(page, () => where)
  await h.signIn(page, creds.owner, creds.password, W)
  const step = async (label: string, fn: () => Promise<void>) => {
    where = `${label} @ ${combo.name}`
    try { await fn(); await h.inspect(page, where) } catch (e) { h.report(where, 'step failed', (e as Error).message.split('\n')[0].slice(0, 160)) }
    if (h.shots) { mkdirSync(h.shots, { recursive: true }); await page.screenshot({ path: resolve(h.shots, `${combo.name}-op-${label.replace(/[^a-z0-9]+/gi, '-')}.png`) }).catch(() => undefined) }
  }
  const go = async (r: string) => { await page.goto(`${h.base}/#${r}`); await page.waitForSelector('.main'); await page.waitForTimeout(400) }
  const closed = async (what: string, sel = '.modal') => { if (await page.locator(sel).count()) h.report(where, 'does not close', `${what} is still open after Esc`) }
  const first = async (q: string) => (await h.api(page, `/v1/run-list?${q}&limit=1`, W)).items?.[0]?.id as string
  const esc = async (what: string) => { await page.keyboard.press('Escape'); await page.waitForTimeout(200); await closed(what) }
  const confirmOpens = async (button: string, what: string) => { await page.locator(button).first().click(); await page.waitForSelector('.modal'); await esc(what) }

  await step('runs: a status tab', async () => { await go('/runs'); await page.click('.segmented button:has-text("Failed")'); await page.waitForSelector('.dt tbody tr, .op-rowcard', { timeout: 5000 }).catch(() => { throw new Error('no failed runs listed') }) })
  await step('runs: search', async () => { await page.fill('input[role=searchbox]', 'timeout'); await page.waitForTimeout(900) })
  await step('runs: clear the filters', async () => { await page.click('button:has-text("Clear filters")') })
  await step('runs: a saved view', async () => { await page.click(`button[aria-expanded]:has-text("${combo.width < 600 ? 'Filters' : 'More filters'}")`); await page.click('.op-view button:has-text("Needs attention")'); await page.waitForTimeout(500) })
  await step('runs: next page', async () => { await go('/runs'); await page.click('button:has-text("Next")'); await page.waitForTimeout(500) })
  await step('runs: open a run from the list', async () => { await go('/runs'); await page.locator('.dt tbody tr a').first().click(); await page.waitForSelector('.rp-detail') })

  const failed = await first('status=failed&workflow=order-intake&mode=live')
  const finished = await first('status=finished&workflow=order-intake&mode=live')
  await step('run: tabs', async () => {
    await go(`/runs/${finished}`)
    await page.waitForSelector('.pl button')
    for (const t of ['Flow', 'Made from it', 'Time and cost', 'Steps']) { const tab = page.locator(`[role=tab]:has-text("${t}")`); if (!(await tab.count())) continue; await tab.first().click(); await page.waitForTimeout(400); await h.inspect(page, `${where} ${t}`) }
  })
  await step('run: a step of the pipeline and back', async () => {
    await page.locator('.pl button').first().click()
    await page.waitForSelector('.pl button[aria-pressed=true]')
    await page.click('.rp-crumbs button:has-text("The whole run")')
    await page.waitForSelector('.rp-detail .rv-paper')
  })
  await step('run: a box and its tabs', async () => {
    await page.click('[role=tab]:has-text("Time and cost")')
    await page.waitForSelector('.wf-row')
    // a box that called a model has every tab
    await page.click('.wf-bar button:has-text("Models")')
    await page.locator('.wf-row[data-kind=box]').first().click()
    await page.waitForSelector('.rp-detail .rp-two')
    for (const t of ['Model', 'Changes', 'Calls', 'Log', 'Data']) { const tab = page.locator(`.rp-detail [role=tab]:has-text("${t}")`); if (await tab.count()) { await tab.first().click(); await page.waitForTimeout(200); await h.inspect(page, `${where} ${t}`) } }
    await page.locator('.rp-detail button:has-text("JSON")').first().click()
  })
  await step('run: the list by keyboard', async () => {
    await page.click('.wf-bar button:has-text("All")')
    await page.locator('.wf-row').first().focus()
    await page.keyboard.press('ArrowDown')
    await page.waitForTimeout(200)
    if (!(await page.evaluate(() => document.activeElement?.classList.contains('wf-row') && document.activeElement !== document.querySelector('.wf-row')))) throw new Error('the arrow key does not move in the list')
  })
  await step('run: test a change in Try and change', async () => {
    await page.click('a:has-text("Test a change")')
    await page.waitForSelector('.pl-flow')
    await page.locator('.pl-left textarea').first().fill('Answer in one line.')
    await page.waitForSelector('button:has-text("Save as a new version")')
  })
  await step('run: a failed run', async () => { await go(`/runs/${failed}`); await page.waitForSelector('.notice.bad'); await page.click('.notice.bad button'); await page.waitForTimeout(300) })
  await step('run: save as a test case dialog', async () => { await go(`/runs/${finished}`); await page.click('button:has-text("Save as a test case")'); await page.waitForSelector('.modal'); await esc('the dialog') })

  await step('review: move with J and K', async () => { await go('/review'); await page.waitForSelector('.rv-detail'); await page.keyboard.press('j'); await page.waitForTimeout(200); await page.keyboard.press('k') })
  await step('review: change then cancel', async () => { await page.keyboard.press('e'); await page.waitForSelector('.rv-fields input, .rv-fields textarea'); await page.keyboard.press('Escape') })
  await step('review: reject asks for a reason', async () => {
    await page.keyboard.press('r')
    await page.waitForSelector('.rv-reject')
    if (!(await page.locator('.rv-actions button.op-danger').isDisabled())) throw new Error('reject can be sent with no reason')
    await page.fill('.rv-reject textarea', 'Duplicate order')
    await page.locator('.rv-reject textarea').blur()
    await page.keyboard.press('Escape')
  })
  await step('review: approve one item', async () => {
    await page.waitForTimeout(600)
    const n = await page.locator('.rv-item').count()
    await page.click('.rv-actions button.pri')
    await page.waitForTimeout(1500)
    if ((await page.locator('.rv-item').count()) >= n) throw new Error('the item is still in the queue after approving')
  })
  await step('review: answered', async () => { await page.click('[role=tab]:has-text("Answered")'); await page.waitForSelector('.op-rowcard') })

  await step('tests: why a case failed', async () => { await go('/tests?workflow=order-intake'); await page.locator('.tm-fail').first().click(); await page.waitForTimeout(500) })
  await step('tests: run now confirmation', async () => { await confirmOpens('button:has-text("Run now"), button:has-text("Run again")', 'the confirmation') })
  const gone = (sel: string) => page.waitForSelector(sel, { state: 'detached' })
  const shoot = async (label: string) => { if (h.shots) { mkdirSync(h.shots, { recursive: true }); await page.screenshot({ path: resolve(h.shots, `${combo.name}-dialog-${label}.png`) }) } }
  // an email with a file: the workflow has to fetch its text from outside, which only a recorded run can answer
  const email = { messageId: 'walk-1', from: 'orders@acme.example', subject: 'Purchase order PO-1', body: 'Please find our purchase order attached.', attachments: [{ ref: 'walk/po-1.pdf', filename: 'po-1.pdf', contentType: 'application/pdf' }] }
  const csvCell = (v: unknown) => `"${JSON.stringify(v).replaceAll('"', '""')}"`
  await step('tests: add a case', async () => {
    await go('/tests?workflow=order-intake'); await page.click('button:has-text("Add a case")')
    await page.getByLabel('Name').fill('walk case'); await page.getByLabel('Input (JSON)').fill('{ "subject": "hello" }')
    await page.getByLabel('Expected output (JSON)').fill('{ "nodes": { "read": { "customer": "Walk" } } }'); await page.getByLabel(/^Tags/).fill('walk, hand')
    await shoot('add')
    await page.click('.modal button[type=submit]'); await gone('.modal'); await page.waitForSelector('[aria-label="Edit walk case"]')
  })
  await step('tests: a wrong expected shape is explained', async () => {
    h.refusing(true)
    await page.click('button:has-text("Add a case")'); await page.getByLabel('Name').fill('bad'); await page.getByLabel('Input (JSON)').fill('{}')
    await page.getByLabel('Expected output (JSON)').fill('{ "label": "x" }'); await page.click('.modal button[type=submit]')
    await page.waitForSelector('.modal .notice.bad li'); await h.inspect(page, `${where} shown`); await esc('the dialog')
    h.refusing(false)
  })
  await step('tests: edit a case', async () => {
    await page.click('[aria-label="Edit walk case"]'); await page.getByLabel('Name').fill('walk case renamed'); await h.inspect(page, `${where} open`)
    await page.click('.modal button[type=submit]'); await gone('.modal'); await page.waitForSelector('[aria-label="Edit walk case renamed"]')
  })
  await step('tests: import names the bad rows', async () => {
    h.refusing(true)
    await page.click('button:has-text("Import")'); await page.getByLabel('Contents').fill('name,input,expected\n,{},{}\nbroken,{x,{}')
    await page.click('.modal button[type=submit]'); await page.waitForSelector('.modal .notice.bad li:has-text("Row 3")'); await h.inspect(page, `${where} shown`); await shoot('import'); await esc('the dialog')
    h.refusing(false)
  })
  await step('tests: import a CSV file', async () => {
    await page.click('button:has-text("Import")')
    const csv = `name,input,expected,tags\nwalk import,${csvCell(email)},${csvCell({ nodes: { read: { customer: 'Walk' } } })},walk\n`
    await page.getByLabel('File (CSV or JSON)').setInputFiles({ name: 'cases.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })
    await page.click('.modal button[type=submit]'); await gone('.modal'); await page.waitForSelector('[aria-label="Delete walk import"]')
  })
  await step('tests: export', async () => {
    for (const f of ['CSV', 'JSON']) {
      const [file] = await Promise.all([page.waitForEvent('download'), page.click('button[aria-label="Export the cases"]').then(() => page.click(`[role^=menuitem]:has-text("Export ${f}")`))])
      if (file.suggestedFilename() !== `order-intake-test-cases.${f.toLowerCase()}`) throw new Error(`downloaded ${file.suggestedFilename()}`)
    }
  })
  await step('tests: a case with no recording cannot be checked', async () => {
    await page.locator('button:has-text("Run now"), button:has-text("Run again")').first().click(); await page.waitForSelector('.modal:has-text("no recording")')
    // the dialog stays until every case is scored
    await page.click('.modal button:has-text("Run now")'); await page.waitForSelector('.modal', { state: 'detached', timeout: 60_000 })
    await page.waitForSelector('tr:has([aria-label="Edit walk import"]) .tm-fail', { timeout: 60_000 })
    await page.click('tr:has([aria-label="Edit walk import"]) .tm-fail')
    await page.waitForSelector('.tm-why .notice.bad:has-text("Cannot be checked")'); await shoot('cannot-be-checked')
  })
  await step('tests: delete the cases again', async () => {
    for (const name of ['walk import', 'walk case renamed']) {
      await page.click(`[aria-label="Delete ${name}"]`); await page.waitForSelector('.modal'); await h.inspect(page, `${where} ${name}`)
      await page.click('.modal button:has-text("Delete")'); await gone('.modal'); await gone(`[aria-label="Delete ${name}"]`)
    }
  })
  await step('deployments: what changed, make live', async () => { await go('/deployments/order-intake'); await page.locator('button:has-text("What changed")').first().click(); await page.waitForSelector('#cmp'); await confirmOpens('button:has-text("Make live")', 'the confirmation') })
  await step('deployments: roll back confirmation', async () => { await confirmOpens('button:has-text("Roll back")', 'the confirmation') })
  await step('schedules: remove confirmation', async () => { await go('/schedules'); await confirmOpens('button[aria-label^="Remove "]', 'the confirmation') })
  await step('alerts: rule limits', async () => { await go('/alerts'); await page.locator('button:has-text("Change limits")').first().click(); await page.waitForTimeout(300) })
  await step('cost: filter by workflow', async () => { await go('/cost'); await page.selectOption('select >> nth=1', { index: 1 }); await page.waitForTimeout(500) })
  const judge = (name: string, tab: string) => async () => { await go('/judges'); await page.click(`.ql a:has-text("${name}")`); await page.click(`[role=tab]:has-text("${tab}")`); await page.waitForTimeout(500) }
  await step('judges: a judge and its versions', async () => { await judge('Customer reply', 'Questions')(); await page.locator('.jd-rows button:has-text("Compare")').first().click(); await page.click('button:has-text("on the marked runs")'); await page.waitForSelector('text=agreed with people on') })
  await step('judges: use another version', async () => { await confirmOpens('.jd-rows button:has-text("Use it")', 'the confirmation') })
  await step('judges: change the questions', async () => { await confirmOpens('button:has-text("Change the questions")', 'the questions') })
  await step('judges: try it on a run', async () => { await judge('Customer reply', 'Try it')(); await page.click('button:has-text("Ask")'); await page.waitForSelector('.jd-answers') })
  await step('judges: where it differs', async () => { await judge('Customer reply', 'Agreement')(); await page.click('summary:has-text("More about this check")'); await page.waitForSelector('text=Where they differ') })
  await step('judges: too few marks', async () => { await judge('Lesson is clear', 'Agreement')(); await page.waitForSelector('h2:has-text("Too few marks")') })
  await step('judges: two outputs', async () => { await judge('Customer reply', 'Compare')(); await page.waitForTimeout(500) })
  await step('judges: mark runs', async () => { await page.click('a:has-text("Mark runs")'); await page.click('.jd-mark-row button:has-text("Cannot tell")'); await page.waitForSelector('text=Saved.') })
  await step('judges: a new checklist', async () => { await go('/judges'); await page.click('button:has-text("Add a judge")'); await page.click('button.pick:has-text("Customer reply")'); await page.click('.modal button[type=submit]'); await page.waitForSelector('.field-error') })
  await esc('the new judge')
  await step('proposals: compare and request', async () => { await go('/proposals'); await page.locator('button:has-text("Compare the wording")').first().click(); await page.waitForTimeout(300); await page.locator('button:has-text("Request a proposal")').first().click(); await page.waitForSelector('#request') })
  await step('proposals: approve confirmation', async () => { await page.keyboard.press('Escape'); await confirmOpens('.ql-row button:has-text("Approve")', 'the confirmation') })
  await step('models', async () => { await go('/models') })
  await step('memory: approve confirmation', async () => { await go('/memory'); await confirmOpens('button:has-text("Approve")', 'the confirmation') })
  await step('memory: forget confirmation', async () => { await page.click('.segmented button:has-text("In use")'); await page.waitForTimeout(500); await confirmOpens('button:has-text("Forget it")', 'the confirmation') })
  await step('blueprints: details', async () => { await go('/blueprints'); await page.locator('.bp-list a').nth(1).click(); await page.waitForTimeout(400) })
  await ctx.close()
}
