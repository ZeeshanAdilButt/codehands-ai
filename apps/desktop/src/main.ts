import { randomBytes } from 'node:crypto'
import { appendFileSync, existsSync as fileExists, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, shell, Tray, type IpcMainInvokeEvent, type MenuItemConstructorOptions, type MessageBoxOptions } from 'electron'
import { backupData, findFreePort, healthy, LOGIN_ITEM, loginItemOn as isLoginItem, mintSession, rotate, ServerProcess, setLoginItem, SettingsFile, storeDataDir, useBuiltInDatabase } from './shell-lib.ts'
import { toggleVoiceTyping } from './voice-typing.ts'

/**
 * The Code Hands AI desktop shell. It owns a window and a tray icon and runs the console server (API, workers, schedules,
 * alert check, database) as one child process on 127.0.0.1. Nothing here touches the machine's startup list, shortcuts
 * or registry unless the owner turns "Start with Windows" on and confirms the dialog that says exactly what changes.
 */
app.setName('Code Hands AI')
/** Installed from the Microsoft Store: Windows gives the app its id, its data folder and its startup entry. */
const fromStore = process.windowsStore === true
// the startup entry is found again by this id
if (!fromStore) app.setAppUserModelId(LOGIN_ITEM)
const userData = process.env.JIFFY_USER_DATA || (fromStore && storeDataDir(process.execPath, process.env.LOCALAPPDATA)) || join(app.getPath('appData'), 'Code Hands AI')
app.setPath('userData', userData)

const dataDir = join(userData, 'data')
const settings = new SettingsFile(join(userData, 'shell-settings.json'))
const appDir = __dirname
const statusPage = join(appDir, 'status.html')

let win: BrowserWindow | undefined
let tray: Tray | undefined
let server: ServerProcess | undefined
let secret = ''
let origin = ''
let quitting = false

const shellLog = join(userData, 'logs', 'shell.log')
rotate(shellLog)
const log = (m: string) => {
  console.log(`[jiffy] ${m}`)
  try {
    mkdirSync(dirname(shellLog), { recursive: true })
    appendFileSync(shellLog, `${new Date().toISOString()} ${m}
`)
  } catch {
    /* logging must never stop the app */
  }
}

// ---- one instance only -------------------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // a second launch brings the window forward; `Code Hands AI.exe --quit` asks the running app to stop everything and exit
  app.on('second-instance', (_e, argv) => (argv.includes('--quit') ? void quit(true) : showWindow()))
}

function makeServer(port: number) {
  const packaged = !process.defaultApp
  const tsc = join(appDir, 'tools', 'tsc', 'lib', 'tsc.exe')
  const s = new ServerProcess({
    execPath: process.execPath,
    script: join(appDir, 'server.mjs'),
    cwd: appDir,
    env: {
      ...process.env,
      JIFFY_DATA_DIR: dataDir,
      JIFFY_PORT: String(port),
      JIFFY_DESKTOP_SECRET: secret,
      JIFFY_REPO_ROOT: join(appDir, 'repo'),
      JIFFY_STATIC_DIR: join(appDir, 'web'),
      ...(packaged ? { JIFFY_TSC: tsc } : {}),
    },
    logFile: join(userData, 'logs', 'server.log'),
  })
  s.on('state', () => updateTray())
  s.on('warning', (w: string) => log(w))
  s.on('step', (step: string) => showStep(step))
  s.on('crashed', (why: string) => {
    log(why)
    showStatus('error', `${why} The log is in ${join(userData, 'logs', 'server.log')}.`)
  })
  return s
}

async function startServer(): Promise<void> {
  if (server?.state === 'running' || server?.state === 'starting') return
  showStatus('starting')
  secret = randomBytes(32).toString('base64url') // new for every launch of the server; only this process knows it
  const port = await findFreePort([settings.get().lastPort ?? 0])
  origin = `http://127.0.0.1:${port}`
  server = makeServer(port)
  try {
    await server.start()
    settings.set({ lastPort: port })
    await signIn()
    await win?.loadURL(origin)
    log(`running at ${origin}`)
  } catch (e) {
    log(`start failed: ${(e as Error).message}`)
    // exit 5: a database other than the built-in one could not be used
    showStatus('error', (e as Error).message, server.exitCode === 5)
  }
  updateTray()
}

async function stopServer(): Promise<void> {
  if (!server || server.state === 'stopped') return
  await server.stop()
  updateTray()
}

/** Trades the launch secret for the owner's session and puts it in this window's cookie jar, nowhere else. */
async function signIn(): Promise<boolean> {
  if (!server || server.state !== 'running') return false
  try {
    const s = await mintSession(server.port, secret)
    await session.defaultSession.cookies.set({ url: origin, name: 'jiffy_session', value: s.token, httpOnly: true, sameSite: 'lax', secure: false, path: '/', expirationDate: Math.floor(new Date(s.expiresAt).getTime() / 1000) })
    return true
  } catch (e) {
    log(`sign-in failed: ${(e as Error).message}`)
    return false
  }
}

// ---- the window ---------------------------------------------------------------------------------------------
function createWindow() {
  win = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 420,
    minHeight: 560,
    show: false,
    title: 'Code Hands AI',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#17191c' : '#ffffff',
    autoHideMenuBar: true,
    icon: join(appDir, 'icon.png'),
    webPreferences: { preload: join(appDir, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, spellcheck: false },
  })
  win.once('ready-to-show', () => win?.show())
  // the window only ever shows the console and the status page; links to other sites open in the browser
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith('file:') || (origin && url.startsWith(origin + '/')) || url === origin) return
    e.preventDefault()
    openExternal(url)
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-attach-webview', (e) => e.preventDefault())
  // closing the window hides it to the tray; Quit in the tray (or the menu) stops everything
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault()
      win?.hide()
    }
  })
}

function openExternal(url: string) {
  if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow()
  if (win!.isMinimized()) win!.restore()
  win!.show()
  win!.focus()
}

function showStatus(state: 'starting' | 'stopped' | 'error', message = '', builtIn = false) {
  void win?.loadFile(statusPage, { query: { state, message, ...(builtIn ? { builtIn: '1' } : {}) } })
}

/** Written into the status page that is already showing: loading it again for each step could end after the console has loaded. */
function showStep(step: string) {
  if (!win || win.isDestroyed() || !win.webContents.getURL().startsWith('file:')) return
  void win.webContents.executeJavaScript(`{ const e = document.getElementById('step'); if (e) e.textContent = ${JSON.stringify(step)} }`).catch(() => {})
}

/** A Store app is turned on and off in the Windows settings; the page that opens lists it by name. */
const startWithWindows = (): MenuItemConstructorOptions =>
  fromStore
    ? { label: 'Start with Windows (opens Settings)', click: () => void shell.openExternal('ms-settings:startupapps') }
    : { label: 'Start with Windows', type: 'checkbox', checked: loginItemOn(), click: () => void toggleStartOnLogin() }

// ---- tray and menu -------------------------------------------------------------------------------------------
function trayMenu() {
  const running = server?.state === 'running'
  const busy = server?.state === 'starting' || server?.state === 'stopping'
  return Menu.buildFromTemplate([
    { label: 'Open Code Hands AI', click: () => showWindow() },
    { type: 'separator' },
    { label: running || server?.state === 'starting' ? 'Running' : 'Stopped', enabled: false },
    { label: 'Start', enabled: !running && !busy, click: () => void startServer().then(() => showWindow()) },
    { label: 'Stop', enabled: running, click: () => void stopServer().then(() => showStatus('stopped')) },
    { type: 'separator' },
    startWithWindows(),
    { label: 'Open data folder', click: () => void shell.openPath(userData) },
    { label: 'Back up data', enabled: !busy, click: () => void backUp() },
    { type: 'separator' },
    { label: 'Quit', click: () => void quit() },
  ])
}

function updateTray() {
  if (!tray || tray.isDestroyed()) return
  tray.setContextMenu(trayMenu())
  tray.setToolTip(`Code Hands AI: ${server?.state === 'running' ? 'running' : server?.state ?? 'stopped'}`)
}

const loginItemOn = () => {
  try {
    return isLoginItem(app)
  } catch {
    return false
  }
}

/** A dialog over the window when it is showing, else on its own. */
const ask = (o: MessageBoxOptions) => (win && !win.isDestroyed() && win.isVisible() ? dialog.showMessageBox(win, o) : dialog.showMessageBox(o))

/** Stops the server so the files are at rest, copies the data folder, and starts it again. */
async function backUp() {
  const picked = await dialog.showOpenDialog({ title: 'Choose where to keep the backup', properties: ['openDirectory', 'createDirectory'] })
  const parent = picked.filePaths[0]
  if (picked.canceled || !parent) return
  const wasRunning = server?.state === 'running'
  try {
    if (wasRunning && !(await mayStop('Back up and stop it', 'Backing up stops the server for a moment. The work starts again afterwards.'))) return
    await stopServer()
    showStatus('stopped')
    const to = backupData(dataDir, parent)
    log(`backup made at ${to}`)
    const elsewhere = process.env.DATABASE_URL || fileExists(join(dataDir, 'database.enc.json'))
    await ask({ type: 'info', title: 'Back up data', message: 'The backup is complete.', detail: `${to}\n\nIt holds your keys and passwords with what opens them, so keep it as private as this computer. Your project folders are not part of it.${elsewhere ? ' Your own Postgres database is not part of it either: back that up with its own tools.' : ''}` })
  } catch (e) {
    log(`backup failed: ${(e as Error).message}`)
    await ask({ type: 'error', title: 'Back up data', message: 'The backup was not made.', detail: `${(e as Error).message}\n\nNothing in your data was changed. Choose another folder, or free some disk space, and try again.` })
  } finally {
    if (wasRunning && server?.state === 'stopped') await startServer()
  }
}

/** True when nothing is running, or the owner agrees to cut it off. */
async function mayStop(yes: string, what: string): Promise<boolean> {
  const n = (await server?.busy()) ?? 0
  if (!n) return true
  const r = await ask({ type: 'warning', title: 'Work is running', message: `${n === 1 ? '1 run is' : `${n} runs are`} still working.`, detail: what, buttons: [yes, 'Keep running'], defaultId: 1, cancelId: 1 })
  return r.response === 0
}

/** Off by default. Turning it on asks first and says exactly what changes. Turning it off asks too. */
async function toggleStartOnLogin() {
  const turnOn = !loginItemOn()
  const r = await dialog.showMessageBox(win && !win.isDestroyed() ? win : (undefined as never), {
    type: 'question',
    title: 'Start with Windows',
    message: turnOn ? 'Start Code Hands AI when you sign in to Windows?' : 'Stop starting Code Hands AI when you sign in to Windows?',
    detail: turnOn
      ? 'This adds one entry, "Code Hands AI", to the list of apps that start with your Windows account (the same list as Settings, Apps, Startup). Nothing else on the computer changes. You can turn it off here at any time.'
      : 'This removes the "Code Hands AI" entry from the list of apps that start with your Windows account.',
    buttons: [turnOn ? 'Add to startup' : 'Remove from startup', 'Cancel'],
    defaultId: 1,
    cancelId: 1,
  })
  if (r.response !== 0) return updateTray()
  setLoginItem(app, turnOn)
  settings.set({ startOnLogin: turnOn })
  updateTray()
}

let asking = false
/** `now` is for `--quit`, which must not wait for a person. */
async function quit(now = false) {
  if (quitting || (asking && !now)) return
  if (!now) {
    asking = true
    const yes = await mayStop('Quit anyway', 'Quitting stops it part way. It is taken up again the next time the app starts; a run that is cut off three times is marked failed.').finally(() => (asking = false))
    if (!yes || quitting) return
  }
  quitting = true
  log(`quit: stopping the server (${server?.state ?? 'none'})`)
  const code = await stopServer().then(() => 'ok', (e) => String(e))
  log(`quit: server stop finished (${code}), exiting`)
  tray?.destroy()
  app.exit(0)
}

// ---- what the page may ask of the shell ----------------------------------------------------------------------
const fromOurPage = (e: IpcMainInvokeEvent) => {
  const url = e.senderFrame?.url ?? ''
  return !!origin && (url === origin || url.startsWith(origin + '/'))
}

ipcMain.handle('jiffy:pick-folder', async (e, o: { title?: string; defaultPath?: string } = {}) => {
  if (!fromOurPage(e)) return null
  const r = await dialog.showOpenDialog(win!, { title: String(o.title ?? 'Choose a folder').slice(0, 120), defaultPath: typeof o.defaultPath === 'string' && o.defaultPath ? o.defaultPath : undefined, properties: ['openDirectory', 'createDirectory'] })
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0]
})
// only while our window has the keyboard: the keys go to whichever window has it
ipcMain.handle('jiffy:voice-typing', async (e) => (fromOurPage(e) && win?.isFocused() ? toggleVoiceTyping() : false))
ipcMain.handle('jiffy:sign-in', async (e) => (fromOurPage(e) ? signIn() : false))
ipcMain.handle('jiffy:start', async (e) => {
  if (!e.senderFrame?.url.startsWith('file:')) return false
  await startServer()
  return true
})

ipcMain.handle('jiffy:use-built-in', async (e) => {
  if (!e.senderFrame?.url.startsWith('file:')) return false
  useBuiltInDatabase(dataDir, process.env)
  log('switched to the built-in database')
  await startServer()
  return true
})

// ---- start ---------------------------------------------------------------------------------------------------
app.on('window-all-closed', () => undefined) // the tray keeps the app running
app.on('before-quit', (e) => {
  if (!quitting) {
    e.preventDefault()
    void quit()
  }
})

void app.whenReady().then(async () => {
  if (!app.hasSingleInstanceLock()) return
  // nothing from a web page may use the camera, location and so on
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false))
  tray = new Tray(nativeImage.createFromPath(join(appDir, 'tray.png')).resize({ width: 16, height: 16 }))
  tray.on('click', () => showWindow())
  updateTray()
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { label: 'Code Hands AI', submenu: [startWithWindows(), { label: 'Open data folder', click: () => void shell.openPath(userData) }, { type: 'separator' }, { label: 'Back up data', click: () => void backUp() }, { type: 'separator' }, { label: 'Quit', accelerator: 'Ctrl+Q', click: () => void quit() }] },
      { label: 'View', submenu: [{ role: 'reload' }, { role: 'toggleDevTools' }, { type: 'separator' }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
    ]),
  )
  createWindow()
  // started with --hidden (the login item) the window stays in the tray until opened
  if (process.argv.includes('--hidden')) win?.hide()
  await startServer()
  // keep the sign-in fresh: a session that ran out is replaced without the owner doing anything
  setInterval(async () => {
    if (server?.state === 'running' && (await healthy(server.port))) {
      const me = await fetch(`${origin}/v1/auth/me`, { headers: { cookie: (await session.defaultSession.cookies.get({ url: origin, name: 'jiffy_session' })).map((c) => `${c.name}=${c.value}`).join('; ') } }).catch(() => undefined)
      if (me && me.status === 401) await signIn()
    }
  }, 30 * 60_000).unref()
})
