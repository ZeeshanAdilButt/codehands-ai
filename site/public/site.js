import { JOBS, SENTENCES } from './jobs.js'

const $ = (id) => document.getElementById(id)
const still = matchMedia('(prefers-reduced-motion: reduce)').matches
const GLIDE = 'cubic-bezier(0.45, 0, 0.1, 1)'
const SVG = 'http://www.w3.org/2000/svg'
const ICONS = {
  AI: 'M3 6h12v8.5H3zM9 6V2.5M6.5 9.6v1.6M11.5 9.6v1.6',
  Code: 'M6.2 4.5 2 9l4.2 4.5M11.8 4.5 16 9l-4.2 4.5',
  done: 'm3.8 9.6 3.4 3.4 7-7.6',
  bad: 'M9 3.6v6.6M9 13.9v.2',
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c !== null && c !== undefined))
  return node
}
function svg(tag, attrs) {
  const node = document.createElementNS(SVG, tag)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}
function icon(name) {
  const s = svg('svg', { viewBox: '0 0 18 18', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })
  s.append(svg('path', { d: ICONS[name] }))
  return s
}

/* ---- the run ---- */

let turn = 0 // a new run makes the older one stop
let current = JOBS[0]
let scene = null
let tour = !still
let onScreen = false

// Resolves to false when this run is no longer the one on the screen. While nobody can see it, the tour waits.
async function rest(ms, mine) {
  if (!still) await new Promise((r) => setTimeout(r, ms))
  while (mine === turn && tour && (!onScreen || document.hidden)) await new Promise((r) => setTimeout(r, 250))
  return mine === turn
}

function drawPaper({ title, text, rows = [], sum, note, hidden }) {
  const spots = {}
  const word = (key, value) => (spots[key] = el('mark', { textContent: value }))
  const list = el('dl')
  rows.forEach(([a, b], i) => list.append(el('div', {}, el('dt', { textContent: a }), el('dd', {}, word(i, b)))))
  if (sum) list.append(el('div', { className: 'sum' }, el('dt', { textContent: sum[0] }), el('dd', {}, word('sum', sum[1]))))
  const paper = el('li', { className: 'paper' },
    el('h3', {}, word('title', title)), el('p', { textContent: text }),
    rows.length ? list : null,
    note ? el('p', { className: 'note' }, word('note', note)) : null,
    hidden ? el('p', { className: 'hidden', textContent: hidden }) : null)
  return { paper, spots }
}

function drawCard({ label, who }) {
  const mark = el('span', { className: 'mark' }, icon(who))
  const told = el('p', { className: 'told' })
  const card = el('li', { className: 'card wait' }, mark, el('h3', { textContent: label }), el('span', { className: 'who', textContent: who }), told)
  return { card, mark, told, set(state) { card.className = `card ${state}`; if (state === 'done' || state === 'bad') mark.replaceChildren(icon(state)) } }
}

function draw(job) {
  const { paper, spots } = drawPaper(job.paper)
  const [read, check, last] = [job.read, job.check, job.last].map(drawCard)
  const you = el('li', { className: 'decision' }, el('p', { className: 'idle' }, job.ask ? job.ask.who : 'You', el('span', { textContent: 'Only if something is not right' })))
  const asked = el('li', { className: 'asked' }, el('span', { textContent: 'You asked for this' }), job.asked)
  $('cards').replaceChildren(asked, paper, read.card, check.card, you, last.card)
  const wire = (kind) => {
    const g = svg('g', { class: kind })
    g.append(svg('path', { class: 'base' }), svg('path', { class: 'live', pathLength: 1 }), svg('path', { class: 'head' }))
    return g
  }
  scene = { job, asked, paper, spots, read, check, last, you, wires: { a: wire(''), b: wire(''), past: wire('alt'), down: wire('person'), up: wire('person') } }
  $('wires').replaceChildren(...Object.values(scene.wires))
  layout()
}

// The lines and the papers that travel on them use the same path.
function layout() {
  if (!scene) return
  const { paper, read, check, last, you, wires } = scene
  const bottom = (n) => n.offsetTop + n.offsetHeight
  const line = (g, x, from, to) => {
    g.dataset.d = `M${x} ${from + 3}V${to - 5}`
    g.children[0].setAttribute('d', g.dataset.d)
    g.children[1].setAttribute('d', g.dataset.d)
    g.children[2].setAttribute('d', `M${x - 6} ${to - 12} ${x} ${to - 5}l6-7`)
  }
  const side = read.card.offsetLeft + 31
  const middle = you.offsetLeft + you.offsetWidth / 2
  line(wires.a, middle, bottom(paper), read.card.offsetTop)
  line(wires.b, middle, bottom(read.card), check.card.offsetTop)
  line(wires.down, middle, bottom(check.card), you.offsetTop)
  line(wires.up, middle, bottom(you), last.card.offsetTop)
  line(wires.past, Math.min(side, you.offsetLeft - 16), bottom(check.card), last.card.offsetTop)
}

async function travel(wire, mine, ms = 620) {
  wire.classList.add('on')
  if (still) return mine === turn
  const sheet = el('i', { className: wire.classList.contains('person') ? 'sheet person' : 'sheet' })
  sheet.style.offsetPath = `path('${wire.dataset.d}')`
  $('stage').append(sheet)
  sheet.animate([{ offsetDistance: '0%', opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 1, offset: 0.85 }, { offsetDistance: '100%', opacity: 0 }], { duration: ms, easing: GLIDE, fill: 'both' })
  const ok = await rest(ms, mine)
  sheet.remove()
  return ok
}

// What the AI reads flies from its place on the paper into the step.
async function fly(from, chip, mine) {
  from.parentElement.classList.add('taken')
  if (still) return chip.classList.remove('off')
  const box = $('stage').getBoundingClientRect()
  const [a, b] = [from.getBoundingClientRect(), chip.getBoundingClientRect()]
  const copy = el('span', { className: 'flying', textContent: chip.textContent })
  $('stage').append(copy)
  const at = (r) => `translate(${r.left - box.left}px, ${r.top - box.top}px)`
  await copy.animate([{ transform: at(a), opacity: 0 }, { transform: at(a), opacity: 1, offset: 0.18 }, { transform: at(b), opacity: 1 }], { duration: 780, easing: GLIDE, fill: 'both' }).finished
  copy.remove()
  if (mine === turn) chip.classList.remove('off')
}

function say(text) { if (!tour) $('live').textContent = text }

async function play(job) {
  started = true // somebody who picks a job first must not see it start again
  const mine = ++turn
  current = job
  for (const b of $('jobs').children) {
    b.setAttribute('aria-pressed', String(b.job === job))
    if (b.job === job) showTab(b)
  }
  $('live').textContent = ''
  for (const extra of $('stage').querySelectorAll('.sheet, .flying')) extra.remove()
  draw(job)
  const { asked, paper, spots, read, check, wires } = scene
  if (!still) {
    asked.animate([{ transform: 'translateY(0.7rem)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 450, easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)' })
    paper.animate([{ transform: 'translateY(-2.5rem) rotate(-7deg)', opacity: 0 }, { transform: 'rotate(-1.4deg)', opacity: 1 }], { duration: 600, delay: 600, fill: 'backwards', easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)' })
  }
  if (!(await rest(1550, mine))) return

  if (!(await travel(wires.a, mine))) return
  read.set('busy')
  paper.classList.add('reading')
  const chips = job.read.take.map(([text]) => el('span', { className: 'chip off', textContent: text }))
  read.told.append(...chips)
  if (!(await rest(650, mine))) return
  for (const [i, [, where]] of job.read.take.entries()) {
    fly(spots[where], chips[i], mine)
    if (!(await rest(300, mine))) return
  }
  if (!(await rest(650, mine))) return
  read.set('done')

  if (!(await travel(wires.b, mine))) return
  check.set('busy')
  if (!(await rest(1000, mine))) return
  check.set(job.check.bad ? 'bad' : 'done')
  check.told.textContent = job.check.bad ?? job.check.good
  if (job.check.bad) paper.classList.add('found')
  if (!(await rest(900, mine))) return
  if (job.ask) return askPerson(job, mine)
  if (await travel(wires.past, mine, 1100)) await finish(job, job.end, mine)
}

function drawAsk(you, job) {
  const buttons = job.ask.choices.map((choice) => el('button', { type: 'button', textContent: choice.button, onclick: (e) => { if (e.isTrusted) takeOver(); decide(choice, job) } }))
  you.className = 'decision now'
  you.replaceChildren(el('p', { className: 'q' }, el('b', { textContent: 'Your turn' }), job.ask.question), el('div', { className: 'choices' }, ...buttons))
  return buttons
}

function drawAnswer(you, title, text) {
  you.className = title ? 'decision made' : 'decision free'
  you.replaceChildren(...[title ? el('b', { textContent: title }) : null, el('p', { textContent: text })].filter(Boolean))
}

// The tallest paper and the tallest decision set the height for all jobs, so that the page below never moves.
function reserve() {
  const stage = $('stage')
  stage.style.removeProperty('--paper')
  stage.style.removeProperty('--ask')
  stage.style.removeProperty('--asked')
  let [most, ask, said] = [0, 0, 0]
  for (const job of JOBS) {
    draw(job)
    const { asked, paper, you } = scene
    said = Math.max(said, asked.offsetHeight)
    most = Math.max(most, paper.offsetHeight)
    const see = () => { ask = Math.max(ask, you.offsetHeight) }
    if (job.ask) {
      drawAsk(you, job); see()
      for (const c of job.ask.choices) { drawAnswer(you, `You: ${c.button}`, c.end); see() }
    } else { drawAnswer(you, '', job.end); see() }
  }
  stage.style.setProperty('--paper', `${most}px`)
  stage.style.setProperty('--ask', `${ask}px`)
  stage.style.setProperty('--asked', `${said}px`)
  draw(current)
}

async function askPerson(job, mine) {
  const { you, wires, check } = scene
  if (!(await travel(wires.down, mine))) return
  const buttons = drawAsk(you, job)
  say(`${check.told.textContent}. ${job.ask.question}`)
  if (tour) await showHow(buttons[0], mine)
}

async function decide(choice, job) {
  const mine = ++turn
  const { you, wires } = scene
  const byHand = you.contains(document.activeElement)
  $('tap').getAnimations().forEach((a) => a.cancel())
  drawAnswer(you, `You: ${choice.button}`, choice.end)
  say(choice.end)
  if (byHand) { you.tabIndex = -1; you.focus({ preventScroll: true }) }
  if (!(await rest(500, mine))) return
  if (choice.stops) return next(job, mine)
  if (await travel(wires.up, mine)) await finish(job, null, mine)
}

async function finish(job, words, mine) {
  const { last, you } = scene
  last.set('busy')
  if (!(await rest(800, mine))) return
  last.set('done')
  last.told.textContent = job.last.done
  if (words) {
    drawAnswer(you, '', words)
    say(words)
  }
  await next(job, mine)
}

async function next(job, mine) {
  if (!tour || !(await rest(3600, mine)) || !tour) return
  play(JOBS[(JOBS.indexOf(job) + 1) % JOBS.length])
}

/* ---- the tour: it plays by itself until somebody takes over ---- */

let shown = false
async function showHow(button, mine) {
  // The first decision is left to the visitor. Only when nobody answers does the page show how it goes on.
  const wait = shown ? 1900 : 12000
  shown = true
  if (!(await rest(wait, mine)) || !tour) return
  const box = $('stage').getBoundingClientRect()
  const goal = button.getBoundingClientRect()
  const x = goal.left - box.left + goal.width * 0.6
  const y = goal.top - box.top + goal.height * 0.55
  $('tap').animate([
    { transform: `translate(${x + 90}px, ${y + 70}px)`, opacity: 0 }, { transform: `translate(${x}px, ${y}px)`, opacity: 1, offset: 0.7 },
    { transform: `translate(${x}px, ${y}px) scale(0.7)`, opacity: 1, offset: 0.85 }, { transform: `translate(${x}px, ${y}px) scale(1.25)`, opacity: 0 },
  ], { duration: 1100, easing: GLIDE })
  if (!(await rest(900, mine)) || !tour) return
  button.classList.add('pressed')
  if (!(await rest(220, mine)) || !tour) return
  button.click()
}

function setTour(on) {
  tour = on
  $('tour').textContent = on ? 'Pause' : 'Play them all'
}
function takeOver() { if (tour) setTour(false) }

for (const job of JOBS) {
  const button = el('button', { type: 'button', textContent: job.name, onclick: () => { takeOver(); play(job) } })
  button.job = job
  $('jobs').append(button)
}
// The tabs can be wider than a phone, so the chosen one is moved into view, without moving the page.
function showTab(button) { $('jobs').scrollTo({ left: button.offsetLeft - ($('jobs').clientWidth - button.offsetWidth) / 2, behavior: still ? 'auto' : 'smooth' }) }
$('again').addEventListener('click', () => { takeOver(); play(current) })
$('tour').hidden = still
$('tour').addEventListener('click', () => {
  const on = !tour
  setTour(on)
  if (on) play(current)
})
// Somebody who points at the decision wants to make it.
$('cards').addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && e.target.closest('.decision.now')) takeOver() })
$('cards').addEventListener('focusin', takeOver)

let started = false
let stageWidth = 0
const fit = () => { reserve(); if (started) play(current) }
new ResizeObserver(([e]) => { if (e.contentRect.width !== stageWidth) { stageWidth = e.contentRect.width; fit() } else layout() }).observe($('stage'))
new IntersectionObserver(([entry]) => {
  onScreen = entry.isIntersecting
  // On a low screen a third of the run never fits, so most of the screen is enough.
  const enough = Math.min(entry.boundingClientRect.height * 0.35, innerHeight * 0.6)
  if (!started && entry.intersectionRect.height >= enough) play(current)
}, { threshold: [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.36] }).observe($('stage'))

/* ---- the small pictures move once, when they come into view ---- */

const seen = new IntersectionObserver((entries) => {
  for (const e of entries) if (e.isIntersecting) { e.target.classList.add('seen'); seen.unobserve(e.target) }
}, { threshold: 0.6 })
for (const item of document.querySelectorAll('.cases > li')) seen.observe(item)

/* ---- the sentence ---- */

const sentence = $('sentence')
const write = (parts) => parts.map(([text, who]) => (who ? el('mark', { className: who, textContent: text }) : text))
let which = 0
let auto = !still

function showSentence(i) {
  which = i % SENTENCES.length
  sentence.replaceChildren(...write(SENTENCES[which]))
  if (still) return
  sentence.querySelectorAll('mark').forEach((m, k) => m.animate([{ opacity: 0, translate: '0 0.5em' }, { opacity: 1, translate: '0 0' }], { duration: 480, delay: k * 170, easing: 'cubic-bezier(0.2, 0.85, 0.25, 1)', fill: 'backwards' }))
}
// The longest sentence decides the height, so that the page does not move when the words change.
function keepHeight() {
  const now = [...sentence.childNodes]
  sentence.style.minHeight = ''
  const most = Math.max(...SENTENCES.map((s) => { sentence.replaceChildren(...write(s)); return sentence.offsetHeight }))
  sentence.replaceChildren(...now)
  sentence.style.minHeight = `${most}px`
}
let width = 0
new ResizeObserver(([e]) => { if (e.contentRect.width !== width) { width = e.contentRect.width; keepHeight() } }).observe(sentence.parentElement)
document.fonts?.ready.then(() => { keepHeight(); if (stageWidth) fit() })
$('other').hidden = false
$('other').addEventListener('click', () => { auto = false; showSentence(which + 1) })
if (!still) {
  let inView = false
  new IntersectionObserver(([e]) => { inView = e.isIntersecting }, { threshold: 0.8 }).observe(sentence)
  setInterval(() => { if (auto && inView && !document.hidden) showSentence(which + 1) }, 5200)
}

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
