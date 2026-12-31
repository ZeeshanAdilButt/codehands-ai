import { JOBS } from './jobs.js'

const $ = (id) => document.getElementById(id)
const SVG = 'http://www.w3.org/2000/svg'
const ICONS = { done: 'm5 9.4 2.8 2.8L13.2 6', stop: 'M9 4.8v5M9 13v.2', wait: '' }

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c !== null && c !== undefined))
  return node
}
function icon(name) {
  const s = document.createElementNS(SVG, 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 18 18', 'aria-hidden': 'true', class: `mark ${name}` })) s.setAttribute(k, v)
  const path = document.createElementNS(SVG, 'path')
  path.setAttribute('d', ICONS[name])
  s.append(path)
  return s
}

/* ---- the run: it stands still where the workflow stopped, and goes on when the visitor decides ---- */

let current = JOBS[0]

function drawPaper({ title, text, rows = [], sum, note, hidden }) {
  const row = ([a, b], className = '') => el('div', { className }, el('dt', { textContent: a }), el('dd', { textContent: b }))
  return el('div', { className: 'paper' },
    el('h3', { textContent: title }), el('p', { textContent: text }),
    rows.length ? el('dl', {}, ...rows.map((r) => row(r)), sum ? row(sum, 'sum') : null) : null,
    note ? el('p', { className: 'note', textContent: note }) : null,
    hidden ? el('p', { className: 'note', textContent: hidden }) : null)
}

const drawStep = (state, { label, who }, told) =>
  el('li', { className: `step ${state}` }, icon(state), el('div', {}, el('h3', { textContent: label }), told ? el('p', { textContent: told }) : null), el('span', { className: 'who', textContent: who }))

function drawDecision(job, choice) {
  if (!job.ask) return el('li', { className: 'decision free' }, el('p', { textContent: job.end }))
  if (choice) {
    return el('li', { className: 'decision', tabIndex: -1 }, el('p', { textContent: `You chose: ${choice.button}` }), el('p', { textContent: choice.end }),
      el('button', { type: 'button', className: 'again', textContent: 'Decide again', onclick: () => { show(job); $('panel').querySelector('.choices button').focus({ preventScroll: true }) } }))
  }
  return el('li', { className: 'decision' }, el('p', { textContent: job.ask.question }),
    el('div', { className: 'choices' }, ...job.ask.choices.map((c) => el('button', { type: 'button', textContent: c.button, onclick: () => decide(job, c) }))))
}

function show(job, choice) {
  current = job
  for (const b of $('jobs').children) b.setAttribute('aria-pressed', String(b.job === job))
  const { read, check, last } = job
  const done = !job.ask || (choice && !choice.stops)
  $('panel').replaceChildren(
    el('p', { className: 'asked', textContent: job.asked }),
    drawPaper(job.paper),
    el('ol', {},
      drawStep('done', read, read.take.join(', ')),
      drawStep(check.bad ? 'stop' : 'done', check, check.bad ?? check.good),
      drawDecision(job, choice),
      drawStep(done ? 'done' : 'wait', last, done ? last.done : choice ? 'Not done' : 'Waits for the answer')))
}

function decide(job, choice) {
  show(job, choice)
  $('panel').querySelector('.decision').focus({ preventScroll: true })
}

// The tallest job sets the height for all, so that the page below never moves.
function reserve() {
  const panel = $('panel')
  const now = [...panel.childNodes]
  const job = current
  panel.style.minHeight = ''
  let most = 0
  for (const j of JOBS) for (const c of [undefined, ...(j.ask?.choices ?? [])]) { show(j, c); most = Math.max(most, panel.offsetHeight) }
  show(job)
  panel.replaceChildren(...now)
  panel.style.minHeight = `${most}px`
}

for (const job of JOBS) {
  const button = el('button', { type: 'button', textContent: job.name, onclick: () => {
    show(job)
    // the tabs can be wider than a phone: the chosen one moves into view, the page does not
    $('jobs').scrollTo({ left: button.offsetLeft - ($('jobs').clientWidth - button.offsetWidth) / 2 })
  } })
  button.job = job
  $('jobs').append(button)
}
show(current)

let width = 0
new ResizeObserver(([e]) => { if (e.contentRect.width !== width) { width = e.contentRect.width; reserve() } }).observe(document.body)
document.fonts?.ready.then(reserve)

// A Mac cannot start the Windows app, so it sees the commands first.
if (/^mac/i.test(navigator.userAgentData?.platform ?? navigator.platform)) {
  document.documentElement.classList.add('mac')
  $('mac').open = true
}

/* ---- send the page to a computer, copy the commands ---- */

function tell(button, text) {
  const before = button.dataset.text ??= button.textContent
  button.textContent = text
  setTimeout(() => { button.textContent = before }, 2500)
}
for (const link of document.querySelectorAll('.share')) {
  link.addEventListener('click', async (event) => {
    if (!navigator.share) return // the link itself opens an email
    event.preventDefault()
    try { await navigator.share({ title: 'Code Hands AI', url: 'https://codehandsai.com/' }) } catch { /* closed without sending */ }
  })
}
for (const link of document.querySelectorAll('a[href="#start"]')) link.addEventListener('click', () => { $('mac').open = true })
if (navigator.clipboard) {
  $('copy').hidden = false
  $('copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('commands').textContent); tell($('copy'), 'Copied') } catch { tell($('copy'), 'Select the text and copy it') }
  })
}
