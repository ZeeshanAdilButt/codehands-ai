import '../../console/web/src/starting.css'
import './splash.css'
import { getTheme, showTheme } from '../../console/web/src/theme.ts'
import { bridge } from './bridge.ts'
import { startAnalytics } from './analytics.ts'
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
/** The loader of the console (Starting in ui.tsx), here before React is. A new step only changes the words, so the line keeps moving. */
function working(text: string): void {
  if (!root.querySelector('.starting')) {
    const box = document.createElement('div')
    box.className = 'splash starting'
    box.setAttribute('role', 'status')
    box.setAttribute('aria-busy', 'true')
    box.innerHTML = `<svg class="starting-mark" viewBox="0 0 256 256" aria-hidden="true"><rect width="256" height="256" rx="56" fill="#ffe45c"/><path transform="translate(17.92 18.35) scale(0.86)" fill="#0b0b0c" fill-rule="evenodd" d="M34 207V131A83 83 0 0 1 117 48H139A83 83 0 0 1 222 131V187A20 20 0 0 1 182 187V163A13 13 0 0 0 156 163V207H115V184A20 20 0 0 0 75 184V207z M152 80H96A56 56 0 0 0 152 136z"/></svg>
      <span class="starting-line" aria-hidden="true">${Array.from({ length: 9 }, (_, i) => `<i style="--i:${i}"></i>`).join('')}</span><p class="starting-words"></p>`
    root.replaceChildren(box)
  }
  root.querySelector('.starting-words')!.textContent = text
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
  showTheme(getTheme())
  if (!navigator.locks || !window.indexedDB || !window.Worker || !window.WebAssembly) {
    return show('This browser cannot run Code Hands AI', 'Open this page over https in an up to date Chrome, Edge, Firefox or Safari.')
  }
  working('Opening Code Hands AI')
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
      if (data.kind === 'progress') working(`${data.step}. The first start takes a little longer.`)
      if (data.kind === 'ready') ok()
      if (data.kind === 'failed') no(new Error(data.message))
      if (data.kind === 'trouble') alert(data.message)
    })
    worker.addEventListener('error', (e) => no(new Error(e.message || 'The program could not be loaded.')))
  })
  await ready
  // Keep speech off outside servers.
  for (const name of ['SpeechRecognition', 'webkitSpeechRecognition']) Object.defineProperty(window, name, { value: undefined, configurable: true })
  ;(window as unknown as { codehandsBrowser: unknown }).codehandsBrowser = { startOver: askStartOver, usage: startAnalytics('browser') }
  // the loader stays until the console draws over it
  await import('../../console/web/src/main.tsx')
  performance.mark('codehands-ready')
}

begin().catch((e) => {
  console.error(e)
  show('Code Hands AI could not start', String((e as Error)?.message ?? e), again)
})
