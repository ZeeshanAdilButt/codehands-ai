import './splash.css'
import { bridge } from './bridge.ts'
import { askStartOver, startOverIfAsked } from './start-over.ts'
import type { FromWorker } from '../worker/messages.ts'

/** PGlite's own name for the database of worker/pglite.ts. */
const DATABASES = ['/pglite/codehands-data']
const root = document.getElementById('root')!

function show(title: string, text: string, button?: { label: string; run: () => void }): void {
  const box = document.createElement('div')
  box.className = 'splash'
  box.setAttribute('role', 'status')
  const h = document.createElement('h1')
  h.textContent = title
  const p = document.createElement('p')
  p.textContent = text
  box.append(h, p)
  if (button) {
    const b = document.createElement('button')
    b.textContent = button.label
    b.onclick = button.run
    box.append(b)
  }
  root.replaceChildren(box)
}
const again = { label: 'Try again', run: () => location.reload() }

/** One tab at a time: two would write over each other's copy of the database. The lock goes when the tab does. */
const takeLock = () => new Promise<boolean>((ok) => {
  void navigator.locks.request('codehands-workspace', { ifAvailable: true }, (lock) => {
    ok(!!lock)
    return lock ? new Promise<never>(() => {}) : undefined
  })
})
/** A reload asks for the lock while the old page still lets go of it. */
async function lockSoon(): Promise<boolean> {
  for (let i = 0; i < 6; i++) {
    if (await takeLock()) return true
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

async function begin(): Promise<void> {
  if (!navigator.locks || !window.indexedDB || !window.Worker || !window.WebAssembly) {
    return show('This browser cannot run Code Hands AI', 'Open this page over https in an up to date Chrome, Edge, Firefox or Safari.')
  }
  show('Code Hands AI', 'Starting.')
  if (!(await lockSoon())) {
    return show('Code Hands AI is open in another tab', 'Your work is stored in this browser, and only one tab at a time can use it. Go to the other tab, or close it and try again here.', again)
  }
  await startOverIfAsked(DATABASES)
  // without this the browser may clear the data when it runs low on space. It may say no, and then nothing changes
  void navigator.storage?.persist?.().catch(() => false)

  const worker = new Worker(new URL('../worker/main.ts', import.meta.url), { type: 'module' })
  bridge(worker)
  const ready = new Promise<void>((ok, no) => {
    worker.addEventListener('message', ({ data }: MessageEvent<FromWorker>) => {
      if (data.kind === 'progress') show('Code Hands AI', `${data.step}. The first start takes a little longer.`)
      if (data.kind === 'ready') ok()
      if (data.kind === 'failed') no(new Error(data.message))
      if (data.kind === 'trouble') alert(data.message)
    })
    worker.addEventListener('error', (e) => no(new Error(e.message || 'The program could not be loaded.')))
  })
  await ready
  // Chrome turns speech into text on its maker's servers, and here nothing leaves the browser but calls to the chosen AI provider
  for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) Object.defineProperty(window, name, { value: undefined, configurable: true })
  ;(window as unknown as { codehandsBrowser: unknown }).codehandsBrowser = { startOver: askStartOver }
  root.replaceChildren()
  await import('../../console/web/src/main.tsx')
  performance.mark('codehands-ready')
}

begin().catch((e) => {
  console.error(e)
  show('Code Hands AI could not start', String((e as Error)?.message ?? e), again)
})
