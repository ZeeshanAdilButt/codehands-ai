// Checks the built app the way the owner would use it, with stand-in models and CLIs only (nothing paid, nothing real).
//   npx tsx apps/desktop/scripts/verify.ts --exe "<...>\Code Hands AI.exe" [--out DIR]     the packaged app, its real window
//   npx tsx apps/desktop/scripts/verify.ts --server "<...>\server.mjs"                  the bundled server on plain Node
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findExecutable } from '@ap/ai-providers'
import { COMPONENT_TS, SCRIPT_REPLIES } from '../../../packages/builder/test/fixture.ts'
import { ServerProcess, findFreePort, mintSession } from '../src/shell-lib.ts'
import { BLUEPRINT_REPLY, runBoxProbeFlow, runFlow, runTestRunFlow, type Call, type Ui } from '../test/e2e-flow.ts'

const here = dirname(fileURLToPath(import.meta.url))
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}
const exe = arg('exe')
const serverJs = arg('server')
const outDir = resolve(arg('out') ?? join(here, '..', '.build', 'verify'))
if (!exe && !serverJs) throw new Error('Give --exe or --server.')
mkdirSync(outDir, { recursive: true })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const results: [string, boolean, string][] = []
const check = (name: string, ok: boolean, detail = '') => {
  results.push([name, ok, detail])
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`)
}
const portOpen = (port: number) =>
  new Promise<boolean>((res) => {
    const s = createConnection({ port, host: '127.0.0.1' }, () => (s.destroy(), res(true)))
    s.on('error', () => res(false))
  })

// ---- a scratch area in the temp folder, removed at the end ----------------------------------------------------
const scratch = mkdtempSync(join(tmpdir(), 'jv-'))
const userData = join(scratch, 'userdata')
const projects = join(scratch, 'projects')
const cfg = join(scratch, 'gitconfig')
writeFileSync(cfg, '')
writeFileSync(join(scratch, 'script.json'), JSON.stringify(SCRIPT_REPLIES))
writeFileSync(join(scratch, 'component.ts'), COMPONENT_TS)
const sys = process.env.SystemRoot ?? 'C:\\Windows'
const fakes = join(here, '..', 'test', 'fakes')
// only a shim for node, not its folder: whatever else is installed beside node (a real claude or codex) must stay out of reach
const shims = join(scratch, 'shims')
mkdirSync(shims)
// The launch check records the terminal's actual working directory. A probe must never count as a launch.
const opened = join(shims, 'codex-project.txt')
writeFileSync(join(shims, 'codex.cmd'), [
  '@echo off',
  'if "%~1"=="--version" (echo codex-cli 1.0.0 & exit /b 0)',
  'if "%~1"=="login" (echo Logged in using ChatGPT & exit /b 0)',
  'if not "%~1"=="" exit /b 1',
  'cd > "%~dp0codex-project.txt"',
  '',
].join('\r\n'))
writeFileSync(join(shims, 'node.cmd'), `@"${process.execPath}" %*\r\n`)
// Prefer the signed-in stand-in for this walkthrough over the signed-out fixture.
const PATH = [shims, fakes, dirname(findExecutable('git')!), join(sys, 'System32')].join(';')
const identity = { name: 'Verify Owner', email: 'verify@example.com' }
const env: NodeJS.ProcessEnv = {
  PATH, Path: PATH, PATHEXT: process.env.PATHEXT, SystemRoot: sys, ComSpec: process.env.ComSpec, TEMP: process.env.TEMP, TMP: process.env.TMP, APPDATA: join(scratch, 'appdata'), LOCALAPPDATA: process.env.LOCALAPPDATA,
  USERPROFILE: scratch, HOME: scratch, GIT_CONFIG_GLOBAL: cfg, GIT_CONFIG_NOSYSTEM: '1',
  JIFFY_USER_DATA: userData, JIFFY_DATA_DIR: join(userData, 'data'), JIFFY_PROJECTS_DIR: projects, JIFFY_AI_SCRIPT: join(scratch, 'script.json'), CLAUDE_FAKE_COMPONENT_FILE: join(scratch, 'component.ts'),
}

// ---- Chrome DevTools Protocol, to look at and drive the real window ---------------------------------------------
class Cdp {
  private id = 0
  private pending = new Map<number, (v: any) => void>()
  private ws!: WebSocket
  static async connect(debugPort: number, urlStartsWith: string): Promise<Cdp> {
    for (let i = 0; i < 240; i++) {
      try {
        const list = (await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[]
        const page = list.find((t) => t.type === 'page' && t.url.startsWith(urlStartsWith))
        if (page) {
          const c = new Cdp()
          c.ws = new WebSocket(page.webSocketDebuggerUrl)
          await new Promise<void>((res, rej) => ((c.ws.onopen = () => res()), (c.ws.onerror = () => rej(new Error('cdp socket')))))
          c.ws.onmessage = (m) => {
            const j = JSON.parse(String(m.data))
            if (j.id && c.pending.has(j.id)) (c.pending.get(j.id)!(j), c.pending.delete(j.id))
          }
          return c
        }
      } catch {
        /* the app is still starting */
      }
      await sleep(500)
    }
    throw new Error('the window never showed the console')
  }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.id
    // a window that stops answering (hidden, hung) must fail the check with a name, not hang the run
    return new Promise((res, rej) => {
      const t = setTimeout(() => (this.pending.delete(id), rej(new Error(`the window did not answer ${method} within 90 s`))), 90_000)
      this.pending.set(id, (v) => (clearTimeout(t), res(v)))
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  async eval<T = any>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (r.result?.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails).slice(0, 400))
    return r.result?.result?.value as T
  }
  async shot(name: string, width?: number, height?: number) {
    if (width) await this.send('Emulation.setDeviceMetricsOverride', { width, height: height ?? 900, deviceScaleFactor: 1, mobile: width < 500 })
    await sleep(600)
    const r = await this.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(outDir, name), Buffer.from(r.result.data, 'base64'))
    if (width) await this.send('Emulation.clearDeviceMetricsOverride')
  }
  close() {
    this.ws.close()
  }
}
const pageCall = (c: Cdp): Call => async (method, path, body) => {
  const r = await c.eval(`(async () => { const r = await fetch(${JSON.stringify(path)}, { method: ${JSON.stringify(method)}, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop' }, body: ${body === undefined ? 'undefined' : JSON.stringify(JSON.stringify(body))} }); const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null } })()`)
  if (!r) throw new Error(`no answer from the window for ${method} ${path}`)
  return r
}

// ---- running the packaged app ----------------------------------------------------------------------------------
// a fresh free DevTools port for every start: the last one can linger a moment, and another program may hold a fixed one
let DEBUG = 0
const newDebugPort = async () => (DEBUG = await findFreePort([], [9400, 9899]))
let app: ChildProcess | undefined
const launch = (extra: string[] = [], e: NodeJS.ProcessEnv = env) => spawn(exe!, [`--remote-debugging-port=${DEBUG}`, '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion', ...extra], { env: e, stdio: 'ignore', windowsHide: false })
const exited = (p: ChildProcess, ms: number) => new Promise<number | null | 'timeout'>((res) => { if (p.exitCode !== null) return res(p.exitCode); const t = setTimeout(() => res('timeout'), ms); p.once('exit', (c) => (clearTimeout(t), res(c))) })
const lastPort = () => JSON.parse(readFileSync(join(userData, 'shell-settings.json'), 'utf8')).lastPort as number

async function runExe() {
  // first start
  await newDebugPort()
  let t0 = Date.now()
  app = launch()
  let cdp = await Cdp.connect(DEBUG, 'http://127.0.0.1:')
  const firstLoad = Date.now() - t0
  const port = lastPort()
  check('first start: the window loads the console', true, `${(firstLoad / 1000).toFixed(1)} s from launch`)
  check('server answers health on 127.0.0.1', (await fetch(`http://127.0.0.1:${port}/healthz`)).ok)
  check('data lives in the user data folder', existsSync(join(userData, 'data', 'platform')) && existsSync(join(userData, 'shell-settings.json')), userData)
  check('no source checkout needed: the app folder holds the server', existsSync(join(dirname(exe!), 'resources', 'app', 'server.mjs')))
  // With no project open the shell shows Projects whatever the address is. It fills in after its requests answer,
  // so wait for its own headings rather than a fixed pause.
  const bodyText = () => cdp.eval<string>("(document.body && document.body.innerText) || ''")
  for (let i = 0; i < 40 && !/Open an existing project/.test(await bodyText()); i++) await sleep(500)
  const info = await cdp.eval<{ title: string; shell: string; text: string }>(`({ title: document.title, shell: typeof (window.jiffyDesktop && window.jiffyDesktop.pickFolder), text: document.body.innerText })`)
  check('with no project open the window shows Projects: New project and Open an existing project', /New project/.test(info.text) && /Open an existing project/.test(info.text), info.title + ' | ' + info.text.replace(/\s+/g, ' ').slice(0, 160))
  check('the page can reach the shell (folder picker bridge)', info.shell === 'function')
  check('no password page: signed in by the shell', !/Sign in|Forgot your password/.test(info.text))
  const me = await pageCall(cdp)('GET', '/v1/auth/me')
  check('signed in as the owner from the window', me.status === 200 && me.body.user.email === 'owner@codehands.local')
  const bare = await fetch(`http://127.0.0.1:${port}/v1/auth/me`)
  check('a plain request without the window cookie is refused', bare.status === 401)
  const evil = await fetch(`http://127.0.0.1:${port}/api/projects`, { headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' } })
  check('a request from another site is refused', evil.status === 403)
  const loc = await fetch(`http://localhost:${port}/healthz`)
  check('the name localhost is refused (host check)', loc.status === 403)
  await cdp.shot('01-projects-desktop.png')
  await cdp.shot('02-projects-375.png', 375, 800)

  // the whole job, through the window
  const flow = await runFlow({ call: pageCall(cdp), location: projects, project: 'Acme Orders', identity, log: (m) => console.log('      ' + m), gitEnv: env })
  check('new project scaffolded and committed', /Verify Owner <verify@example.com>\|Start the Acme Orders project/.test(flow.firstCommitSubject), flow.root)
  check('interview with the scripted model wrote files into the project', existsSync(join(flow.clientDir, 'workflow.yaml')))
  check('Build it with the stand-in claude gave a diff, type check passed', flow.buildChecks.some((c) => c.name === 'Type check' && c.status === 'pass'), flow.buildChecks.map((c) => `${c.name}:${c.status}`).join(', '))
  check('Accept wrote into the project and Commit committed only those files', flow.commitFiles.join() === flow.accepted.join(), flow.commitFiles.join())
  check('deploy and a sample run from the project files finished', flow.runStatus === 'finished')
  // the headings of the menu open and close their own list, also the one that holds the screen that is shown
  const group = (label: string) => cdp.eval<{ open: string | null; links: number } | null>(`(() => { const b = [...document.querySelectorAll('.nav-group-head')].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); return b && { open: b.getAttribute('aria-expanded'), links: b.parentElement.querySelectorAll('a').length } })()`)
  const toggle = async (label: string) => {
    await cdp.eval(`[...document.querySelectorAll('.nav-group-head')].find((x) => x.textContent.trim() === ${JSON.stringify(label)})?.click()`)
    await sleep(300)
    return group(label)
  }
  await cdp.eval('localStorage.removeItem("jiffy-nav-closed"); location.hash = "/projects"; location.reload()')
  await sleep(3000)
  for (const label of ['Build', 'Operate']) {
    const before = await group(label)
    const shut = await toggle(label)
    const again = await toggle(label)
    check(`the ${label} heading of the menu hides and shows its list`, before?.open === 'true' && before.links > 0 && shut?.open === 'false' && shut.links === 0 && again?.open === 'true' && again.links === before.links, JSON.stringify([before, shut, again]))
  }
  await toggle('Operate')
  await cdp.eval('location.hash = "/deployments"')
  await sleep(1000)
  const reopened = await group('Operate')
  check('going to a screen opens the closed list it is in', reopened?.open === 'true' && reopened.links > 0, JSON.stringify(reopened))

  // look at the app again with a project open
  await cdp.eval('location.hash = "/clients/demo-orders"; location.reload()')
  await sleep(3000)
  const press = async (label: string) => {
    for (let i = 0; i < 60; i++) {
      if (await cdp.eval<boolean>(`(() => {
        const b = [...document.querySelectorAll('button')].find(el => !el.disabled && el.innerText.trim() === ${JSON.stringify(label)})
        if (!b) return false
        b.click()
        return true
      })()`)) return
      await sleep(250)
    }
    await cdp.shot('missing-button.png')
    throw new Error(`Button missing or disabled: ${label}. The window shows ${await cdp.eval<string>('location.hash')}: ${(await bodyText()).replace(/\s+/g, ' ').slice(0, 600)}`)
  }
  await press('Code')
  for (let i = 0; i < 40 && !/Team handoff/.test(await bodyText()); i++) await sleep(250)
  check('the workflow Code tab shows the saved-file handoff', /Team handoff/.test(await bodyText()) && /Continue from files/.test(await bodyText()))
  await cdp.shot('03-client-desktop.png')
  await cdp.shot('04-client-375.png', 375, 800)
  await press('Review workflow files')
  const ui = windowUi(cdp)
  await ui.waitFor('.file-chips input:checked', 15_000)
  const selected = await cdp.eval<string[]>(`[...document.querySelectorAll('.file-chips label')].filter(el => el.querySelector('input:checked')).map(el => el.querySelector('code').textContent)`)
  const folder = 'clients/demo-shop/demo-orders/'
  check('workflow review selects the generated files for this workflow only', selected.includes(folder + 'workflow.yaml') && selected.includes(folder + 'spec.json') && selected.every(f => f.startsWith(folder)))
  await cdp.shot('workflow-files.png')
  await press('Cancel')
  await cdp.eval('location.hash = "/projects"; location.reload()')
  await sleep(2500)
  await cdp.shot('05-project-desktop.png')
  await cdp.shot('06-project-375.png', 375, 800)
  check('Codex has not been opened by a readiness probe', !existsSync(opened))
  await press('Open in Codex')
  for (let i = 0; i < 80 && !existsSync(opened); i++) await sleep(250)
  const cwd = existsSync(opened) && readFileSync(opened, 'utf8').trim()
  check('Open in Codex starts the stand-in CLI in the selected project', !!cwd && resolve(cwd).toLowerCase() === resolve(flow.root).toLowerCase(), cwd || 'No launch recorded')
  const overflow = await cdp.eval<boolean>('document.documentElement.scrollWidth > document.documentElement.clientWidth')
  check('no sideways scroll at the window width', !overflow)
  cdp.close()

  // a second launch brings the first one forward and does not start a second server
  const second = launch()
  const sc = await exited(second, 30_000)
  check('a second launch exits at once (single instance)', sc === 0, String(sc))
  check('and there is still one healthy server', (await fetch(`http://127.0.0.1:${port}/healthz`)).ok)

  // Quit stops the server
  const quit = launch(['--quit'])
  await exited(quit, 30_000)
  const qStart = Date.now()
  const ac = await exited(app, 60_000)
  console.log(`      quit took ${((Date.now() - qStart) / 1000).toFixed(1)} s after the --quit call returned`)
  check('Quit: the app exits', ac === 0, String(ac))
  await sleep(500)
  check('Quit: the server is gone and the port is free', !(await portOpen(port)))
  check('Quit: the database lock file is released', !existsSync(join(userData, 'data', 'server.pid')))

  // second start reuses the data
  await newDebugPort()
  t0 = Date.now()
  app = launch()
  cdp = await Cdp.connect(DEBUG, 'http://127.0.0.1:')
  const secondLoad = Date.now() - t0
  const port2 = lastPort()
  await sleep(2000)
  const call = pageCall(cdp)
  const projectsNow = (await call('GET', '/api/projects')).body
  check('second start reuses the data: the project is open again', projectsNow.current?.name === 'Acme Orders' && projectsNow.recent.length === 1, `${(secondLoad / 1000).toFixed(1)} s, port ${port2}${port2 === port ? ' (same address)' : ''}`)
  check('the built component and the runs are still there', ((await call('GET', '/api/clients')).body as { name: string; ok: boolean }[])[0]?.ok === true && (await call('GET', '/api/projects/current/runs')).body.length === 2)
  // with the project open again the first screen is Home with Needs you; Projects is one click away
  for (let i = 0; i < 40 && !/Needs you/.test(await cdp.eval<string>("(document.body && document.body.innerText) || ''")); i++) await sleep(500)
  const home = await cdp.eval<string>("(document.body && document.body.innerText) || ''")
  check('with a project open the window shows Home with Needs you', /Needs you/.test(home), home.replace(/\s+/g, ' ').slice(0, 160))
  await cdp.shot('07-home-desktop.png')
  await cdp.shot('08-home-375.png', 375, 800)
  const toProjects = await cdp.eval<boolean>(`(() => { const a = [...document.querySelectorAll('a')].find((x) => (x.getAttribute('href') || '').endsWith('#/projects')); if (!a) return false; a.click(); return true })()`)
  for (let i = 0; i < 20 && !/Open an existing project/.test(await cdp.eval<string>("(document.body && document.body.innerText) || ''")); i++) await sleep(500)
  const projText = await cdp.eval<string>("(document.body && document.body.innerText) || ''")
  check('Projects is reachable from Home and shows New project and Open an existing project', toProjects && /New project/.test(projText) && /Open an existing project/.test(projText), toProjects ? '' : 'no link to #/projects on Home')
  await cdp.shot('09-projects-from-home.png')
  await cdp.shot('10-second-start.png')
  cdp.close()
  const q2 = launch(['--quit'])
  await exited(q2, 30_000)
  check('second Quit stops the server too', (await exited(app, 60_000)) === 0 && !(await portOpen(port2)))
}

/** Drives the real window: the same keys and clicks a person would use, through the page itself. */
const windowUi = (c: Cdp): Ui => {
  const q = (s: string) => JSON.stringify(s)
  const waitFor = async (sel: string, ms = 30_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await c.eval<boolean>(`!!document.querySelector(${q(sel)})`)) return true
      await sleep(300)
    }
    return false
  }
  return {
    waitFor,
    async open(hash) {
      // a reload every time: the window learns about a project made through the API only when it loads again
      await c.eval(`location.hash = ${q(hash)}; location.reload()`)
      await sleep(1500)
      await waitFor('.main', 30_000)
      await sleep(500)
    },
    async click(sel) {
      if (!(await c.eval<boolean>(`(() => { const e = document.querySelector(${q(sel)}); if (!e) return false; e.click(); return true })()`))) throw new Error(`nothing to click: ${sel}`)
    },
    text: (sel) => c.eval<string>(sel ? `(document.querySelector(${q(sel)}) || document.body).innerText` : "(document.body && document.body.innerText) || ''"),
    async select(sel, match) {
      const done = await c.eval<boolean>(`(() => { const el = document.querySelector(${q(sel)}); if (!el) return false; const o = [...el.options].find((x) => new RegExp(${q(match.source)}, 'i').test(x.text)); if (!o) return false; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(el, o.value); el.dispatchEvent(new Event('change', { bubbles: true })); return true })()`)
      if (!done) throw new Error(`no option matching ${match} in ${sel}`)
      await sleep(300)
    },
  }
}

/**
 * The job the owner could not do: run a test of a workflow. A second launch of the packaged app on an EMPTY data folder:
 * New project, an Ask AI interview from the order intake blueprint with the scripted stand-in model, Generate files (the folder must
 * have the blueprint's cases and fixtures), open the workflow page and press Run a test in the window, see a finished run in Runs.
 * Then the same on a temporary copy of the Northwind folder (no sample cases), using "Add the blueprint's sample cases".
 */
async function runExeTestRun() {
  const s2 = join(scratch, 'testrun')
  mkdirSync(s2, { recursive: true })
  const ud = join(s2, 'userdata')
  const script = join(s2, 'script.json')
  writeFileSync(script, JSON.stringify([BLUEPRINT_REPLY]))
  const env2: NodeJS.ProcessEnv = { ...env, APPDATA: join(s2, 'appdata'), USERPROFILE: s2, HOME: s2, JIFFY_USER_DATA: ud, JIFFY_DATA_DIR: join(ud, 'data'), JIFFY_PROJECTS_DIR: join(s2, 'projects'), JIFFY_AI_SCRIPT: script }
  const northwind = arg('northwind') ?? 'clients\\demo-shop\\northwind-supplies'
  const haveNorthwind = existsSync(join(northwind, 'workflow.yaml'))
  await newDebugPort()
  const wasEmpty = !existsSync(ud)
  const t0 = Date.now()
  app = launch([], env2)
  let cdp: Cdp
  try {
    cdp = await Cdp.connect(DEBUG, 'http://127.0.0.1:')
  } catch (e) {
    for (const f of [join(ud, 'logs', 'server.log'), join(ud, 'logs', 'shell.log')]) if (existsSync(f)) writeFileSync(join(outDir, 'testrun-' + basename(f)), readFileSync(f))
    throw e
  }
  check('test run: the app starts on an EMPTY data folder and loads the console', wasEmpty, `${((Date.now() - t0) / 1000).toFixed(1)} s`)
  for (let i = 0; i < 40 && !/Open an existing project/.test(await cdp.eval<string>("(document.body && document.body.innerText) || ''")); i++) await sleep(500)
  check('test run: nothing is set up yet (Projects asks for New project)', /New project/.test(await cdp.eval<string>("(document.body && document.body.innerText) || ''")))
  // before a project is open a click in the menu opens the screen or says what is missing, never the same page without a word
  const clickNav = async (hash: string) => {
    const there = await cdp.eval<boolean>(`(() => { const a = document.querySelector('aside a[href="#${hash}"]'); if (!a) return false; a.click(); return true })()`)
    await sleep(1200)
    return there ? cdp.eval<string>("(document.querySelector('main') || document.body).innerText") : 'no such link'
  }
  for (const hash of ['/setup', '/blueprints']) {
    // Blueprints has no place in the menu: Ask AI leads to it
    const inMenu = hash !== '/blueprints'
    if (!inMenu) await cdp.eval(`location.hash = '${hash}'`).then(() => sleep(1200))
    const text = inMenu ? await clickNav(hash) : await cdp.eval<string>("(document.querySelector('main') || document.body).innerText")
    check(`no project open: ${inMenu ? 'the menu opens ' : ''}${hash}${inMenu ? '' : ' opens'}`, text.trim() !== '' && text !== 'no such link' && !/Open an existing project/.test(text), text.replace(/\s+/g, ' ').slice(0, 80))
  }
  for (const [hash, label] of [['/ask', 'Ask AI'], ['/runs', 'Runs'], ['/workflows', 'Workflows']]) {
    const text = await clickNav(hash)
    check(`no project open: ${label} says it needs one`, text.includes(`${label} needs an open project`) && /New project/.test(text), text.replace(/\s+/g, ' ').slice(0, 80))
  }
  await cdp.eval('location.hash = "/projects"')
  await sleep(500)
  try {
    const r = await runTestRunFlow({ call: pageCall(cdp), ui: windowUi(cdp), location: join(s2, 'projects'), project: 'Northwind Check', identity, northwind: haveNorthwind ? northwind : undefined, log: (m) => console.log('      ' + m) })
    check('test run: interview from the order intake blueprint generated 10 cases and 9 fixtures into the folder', r.casesGenerated === 10 && r.fixturesGenerated === 9, `${r.casesGenerated} cases, ${r.fixturesGenerated} fixtures`)
    check('test run: Run a test on the workflow page deployed a draft, said so, and the clean order finished', /Finished/.test(r.firstResult) && /deployed one/.test(r.firstResult), r.firstResult.slice(0, 140))
    check('test run: the unknown product waits for a person and links to Review', /Waiting for a person/.test(r.waitResult) && /Open Review/.test(r.waitResult), r.waitResult.slice(0, 140))
    check('test run: Runs shows a finished run of order-intake', r.runsFinished >= 1, `${r.runsFinished} finished`)
    check(`test run: ${haveNorthwind ? 'a copy of the Northwind folder' : 'a folder made like Northwind'} had no sample and offered Add the blueprint's sample cases`, r.northwindBefore.samples === 0 && r.northwindBefore.canAdd)
    check('test run: Add sample cases added the 10 cases and a test run on it finished', r.northwindAdded === 10 && /Finished/.test(r.northwindResult), r.northwindResult.slice(0, 140))
    check('test run: an order in a PDF is read and finishes', /^finished/.test(r.pdfResult), r.pdfResult)
    if (haveNorthwind) check('test run: the original Northwind folder was not touched', r.northwindSourceUntouched)
    await cdp.eval('location.hash = "/workflow/order-intake"')
    await sleep(1500)
    await cdp.shot('11-run-a-test.png')
  } catch (e) {
    check('test run: the whole flow ran to the end', false, (e as Error).message)
  }
  cdp.close()
  const q = launch(['--quit'], env2)
  await exited(q, 30_000)
  check('test run: Quit stops this app too', (await exited(app!, 60_000)) === 0)
}

/** A third start, with boxes run apart from the server. The desktop app may only do that by default once both pass. */
async function runExeIsolation() {
  const s3 = join(scratch, 'boxes')
  mkdirSync(s3, { recursive: true })
  const ud = join(s3, 'userdata')
  const env3: NodeJS.ProcessEnv = { ...env, APPDATA: join(s3, 'appdata'), USERPROFILE: s3, HOME: s3, JIFFY_USER_DATA: ud, JIFFY_DATA_DIR: join(ud, 'data'), JIFFY_PROJECTS_DIR: join(s3, 'projects'), AP_BOX_ISOLATION: 'on', VERIFY_BOX_CANARY: 'canary' }
  await newDebugPort()
  app = launch([], env3)
  const cdp = await Cdp.connect(DEBUG, 'http://127.0.0.1:')
  try {
    const r = await runBoxProbeFlow({ call: pageCall(cdp), location: join(s3, 'projects'), project: 'Box Check', identity, secrets: ['JIFFY_DESKTOP_SECRET', 'VERIFY_BOX_CANARY'] })
    check('isolation on: a box of the project runs', r.ran, r.detail)
    check('isolation on: the box sees nothing of the server environment (launch secret, canary)', r.server === 'absent', r.server ?? r.detail)
  } catch (e) {
    check('isolation on: a box of the project runs', false, (e as Error).message)
  }
  cdp.close()
  const q = launch(['--quit'], env3)
  await exited(q, 30_000)
  check('isolation on: Quit stops this app too', (await exited(app!, 60_000)) === 0)
}

async function runServer() {
  const secret = 'verify-secret-'.padEnd(48, 'x')
  const port = await findFreePort([], [9100, 9199])
  const mk = () => new ServerProcess({ execPath: process.execPath, script: resolve(serverJs!), cwd: dirname(resolve(serverJs!)), env: { ...env, JIFFY_PORT: String(port), JIFFY_DESKTOP_SECRET: secret, JIFFY_TSC: join(dirname(resolve(serverJs!)), 'tools', 'tsc', 'lib', 'tsc.exe') }, logFile: join(scratch, 'server.log'), readyTimeoutMs: 120_000 })
  const s = mk()
  await s.start()
  const { token } = await mintSession(port, secret)
  const call: Call = async (method, path, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'demo-shop', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await res.text()
    return { status: res.status, body: text ? JSON.parse(text) : null }
  }
  const flow = await runFlow({ call, location: projects, project: 'Acme Orders', identity, log: (m) => console.log('      ' + m), gitEnv: env })
  check('bundled server: whole job runs (project, interview, build, accept, commit, run)', flow.runStatus === 'finished', flow.root)
  check('bundled server: stops cleanly', (await s.stop()) === 0 && !(await portOpen(port)))
  const s2 = mk()
  await s2.start()
  const t2 = (await mintSession(port, secret)).token
  const again = await (await fetch(`http://127.0.0.1:${port}/api/projects`, { headers: { authorization: `Bearer ${t2}` } })).json()
  check('bundled server: second start reuses the data', again.current?.name === 'Acme Orders')
  await s2.stop()
}

try {
  if (exe) {
    await runExe()
    await runExeTestRun()
    await runExeIsolation()
  }
  else await runServer()
} catch (e) {
  check('verification ran to the end', false, (e as Error).message)
} finally {
  try {
    app?.kill()
  } catch {
    /* already gone */
  }
  await sleep(1500)
  try {
    for (const f of [join(userData, 'logs', 'server.log'), join(userData, 'logs', 'shell.log'), join(scratch, 'server.log')]) if (existsSync(f)) writeFileSync(join(outDir, 'copy-' + basename(f)), readFileSync(f))
  } catch {
    /* no log to keep */
  }
  // the verify scratch is ours: remove it (git objects of the throwaway projects live inside it)
  try {
    rmSync(scratch, { recursive: true, force: true })
  } catch {
    /* a file may still be in use; the next run's folder name differs */
  }
}
const bad = results.filter((r) => !r[1])
console.log(`\n${results.length - bad.length} of ${results.length} checks passed.`)
process.exit(bad.length ? 1 : 0)
