import { JOBS } from './jobs.js'

const $ = (id) => document.getElementById(id)

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c !== null && c !== undefined))
  return node
}
function icon(name) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  node.setAttribute('aria-hidden', 'true')
  use.setAttribute('href', `#i-${name}`)
  node.append(use)
  return node
}

/* ---- the app window: every run in it stands still until the visitor decides ---- */

const answers = new Map() // what the visitor chose, for each job
let current = JOBS[0]

function drawPaper({ title, text, rows = [], sum, note }) {
  const row = ([a, b], className = '') => el('div', { className }, el('dt', { textContent: a }), el('dd', { textContent: b }))
  return el('div', { className: 'paper' },
    el('p', { className: 'name', textContent: title }), el('p', { textContent: text }),
    rows.length ? el('dl', {}, ...rows.map((r) => row(r)), sum ? row(sum, 'sum') : null) : null,
    note ? el('p', { className: 'note', textContent: note }) : null)
}

function drawSteps({ steps }, choice) {
  const done = choice && !choice.stops
  const kinds = [['bot', 'AI'], ['code', 'Code'], ['user', choice ? 'You answered' : 'You are here'], ['arrow', done ? 'Done' : choice ? 'Not done' : 'Waits for you']]
  return el('ol', { className: 'steps' }, ...steps.map((label, i) =>
    el('li', { className: i === 2 && !choice ? 'here' : i === 3 && !done ? 'later' : '' }, el('span', { textContent: label }), el('small', {}, icon(kinds[i][0]), kinds[i][1]))))
}

function drawFields({ fields }, choice) {
  return el('div', { className: 'fields' }, el('p', { className: 'label', textContent: choice?.fix ? 'After your changes' : 'What the AI read' }),
    el('dl', {}, ...fields.map(([name, value, stop]) => {
      const fixed = choice?.fix?.[name]
      return el('div', { className: fixed ? 'fixed' : stop && !choice ? 'stop' : '' }, el('dt', { textContent: name }), el('dd', {}, fixed ?? value, fixed ? el('small', { textContent: 'by you' }) : null))
    })))
}

function drawQuestion(job, choice) {
  const { question, why, choices } = job
  if (choice) {
    return el('div', { className: 'ask', tabIndex: -1 }, el('h2', { className: 'question' }, icon(choice.stops ? 'x' : 'check'), choice.done), el('p', { textContent: choice.end }),
      el('div', { className: 'choices' }, el('button', { type: 'button', className: 'app-btn', textContent: 'Undo', onclick: () => decide(job) })))
  }
  return el('div', { className: 'ask', tabIndex: -1 }, el('h2', { className: 'question', textContent: question }),
    el('p', { textContent: why }),
    el('div', { className: 'choices' }, ...choices.map((c) => el('button', { type: 'button', className: 'app-btn', textContent: c.button, onclick: () => decide(job, c) }))))
}

// All the views share one grid cell. The tallest sets its height, even after
// a font change or resize. Only the active view is visible or focusable.
function makeView(job, choice) {
  const view = el('div', { className: 'run', inert: true },
    drawQuestion(job, choice), drawSteps(job, choice),
    el('div', { className: 'pair' }, drawPaper(job.paper), drawFields(job, choice)))
  $('case').append(view)
  return view
}

const views = new Map()
let active
function show(job) {
  current = job
  const answer = answers.get(job)
  if (active) active.inert = true
  active = views.get(job).get(answer)
  // Keep the selected run first in the DOM as well as in the tab order.
  $('case').prepend(active)
  active.inert = false
  for (const b of $('queue').children) {
    b.setAttribute('aria-pressed', String(b.job === job))
    b.lastChild.textContent = answers.has(b.job) ? 'Answered' : ''
  }
  const waiting = JOBS.length - answers.size
  $('waiting').textContent = waiting || ''
  $('place').textContent = `${JOBS.indexOf(job) + 1} of ${JOBS.length}`
  $('run-status').textContent = `${job.paper.title}. ${answer?.done ?? job.question}`
}

function decide(job, choice) {
  if (choice) answers.set(job, choice)
  else answers.delete(job)
  show(job)
  active.firstChild.focus({ preventScroll: true })
}

for (const job of JOBS) {
  views.set(job, new Map([undefined, ...job.choices].map(choice => [choice, makeView(job, choice)])))
  const button = el('button', { type: 'button', onclick: () => show(job) }, el('span', { textContent: job.paper.title }), el('small', { textContent: job.name }), el('small', { className: 'state' }))
  button.job = job
  $('queue').append(button)
}
const step = (by) => show(JOBS[(JOBS.indexOf(current) + by + JOBS.length) % JOBS.length])
$('before').addEventListener('click', () => step(-1))
$('after').addEventListener('click', () => step(1))
show(current)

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
