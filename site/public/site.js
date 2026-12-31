import { JOBS } from './jobs.js'

const $ = (id) => document.getElementById(id)
const still = matchMedia('(prefers-reduced-motion: reduce)')
const TRAVEL = 'cubic-bezier(0.45, 0, 0.1, 1)'
const SVG = 'http://www.w3.org/2000/svg'
const NODE = { w: 162, h: 58, top: 26, second: 134 }

const ICONS = {
  Start: 'M4 1.5h5L12.5 5v9.5h-8.5zM9 1.5V5h3.5',
  AI: 'M2.5 5h11v8h-11zM8 5V2M5.8 8.5v1.6M10.2 8.5v1.6',
  Code: 'M5.5 4 2 8l3.5 4M10.5 4 14 8l-3.5 4',
  You: 'M8 7.6a2.8 2.8 0 1 0 0-5.6 2.8 2.8 0 0 0 0 5.6zM2.6 14c.5-2.8 2.6-4.3 5.4-4.3s4.9 1.5 5.4 4.3',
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
const icon = (d) => {
  const s = svg('svg', { viewBox: '0 0 16 16', width: 16, height: 16, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })
  s.append(svg('path', { d }))
  return s
}

/* ---- the run in the app window ---- */

let turn = 0 // a new run makes the older one stop
let current = JOBS[0]
let graph = null
let tour = !still.matches
let onScreen = false
let runs = 0

// Resolves to false when this run is no longer the one on the screen. While nobody can see it, it waits.
async function rest(ms, mine) {
  if (!still.matches) await new Promise((r) => setTimeout(r, ms))
  while (mine === turn && tour && (!onScreen || document.hidden)) await new Promise((r) => setTimeout(r, 250))
  return mine === turn
}

function drawPaper({ title, text = [], rows = [], sum, note, hidden }) {
  const lines = el('p')
  text.forEach((t, i) => lines.append(...(i ? [el('br'), t] : [t])))
  const list = el('dl')
  for (const [a, b] of rows) list.append(el('div', {}, el('dt', { textContent: a }), el('dd', { textContent: b })))
  if (sum) list.append(el('div', { className: 'sum' }, el('dt', { textContent: sum[0] }), el('dd', { textContent: sum[1] })))
  $('paper').className = 'paper'
  $('paper').replaceChildren(...[
    el('h3', { textContent: title }), lines, rows.length ? list : null,
    note ? el('p', { className: 'note', textContent: note }) : null,
    hidden ? el('p', { className: 'hidden-note', textContent: hidden }) : null,
  ].filter(Boolean))
  if (!still.matches) $('paper').animate([{ transform: 'translate(-3rem, 1rem) rotate(-6deg)', opacity: 0 }, {}], { duration: 700, easing: 'cubic-bezier(0.25, 0.8, 0.25, 1)' })
}

function drawNode([label, who], className) {
  return el('li', { className: `node ${className}` }, icon(ICONS[who]), el('b', { textContent: label }), el('span', { textContent: who }))
}

function drawGraph(job) {
  const plane = $('plane')
  const wires = svg('svg', { class: 'wires', 'aria-hidden': 'true' })
  const list = el('ol')
  const nodes = job.steps.map((s) => drawNode(s, 'wait'))
  const you = job.ask ? drawNode([job.ask.label, 'You'], 'wait person') : null
  const last = nodes.length - 1
  list.append(...nodes.slice(0, last), ...(you ? [you] : []), nodes[last])
  plane.replaceChildren(wires, list)
  const wire = () => {
    const g = svg('g', { class: 'wire' })
    g.append(svg('path', { class: 'base' }), svg('path', { class: 'live', pathLength: 1 }), svg('path', { class: 'head' }))
    wires.append(g)
    return g
  }
  graph = { nodes, you, plane, straight: nodes.slice(1).map(wire), down: you ? wire() : null, up: you ? wire() : null }
  if (you) graph.straight[last - 1].classList.add('direct')
  layout()
}

// The places are worked out once, and both the lines and the papers that travel on them use the same path.
function layout() {
  if (!graph) return
  const { nodes, you, plane } = graph
  const room = $('canvas').clientWidth
  const pad = 18
  const pitch = Math.min(230, Math.max(NODE.w + 30, (room - pad * 2 - NODE.w) / (nodes.length - 1)))
  const width = pad * 2 + NODE.w + pitch * (nodes.length - 1)
  const start = pad + Math.max(0, (room - width) / 2)
  const x = nodes.map((_, i) => start + pitch * i)
  const place = (node, left, top) => { node.style.left = `${left}px`; node.style.top = `${top}px` }
  nodes.forEach((n, i) => place(n, x[i], NODE.top))
  const line = (g, d, tip, up) => {
    g.dataset.d = d
    g.children[0].setAttribute('d', d)
    g.children[1].setAttribute('d', d)
    const [a, b] = tip
    g.children[2].setAttribute('d', up ? `M${a - 5} ${b + 7} ${a} ${b}l5 7` : `M${a - 7} ${b - 5} ${a} ${b}l-7 5`)
  }
  const mid = NODE.top + NODE.h / 2
  graph.straight.forEach((g, i) => line(g, `M${x[i] + NODE.w} ${mid}H${x[i + 1] - 3}`, [x[i + 1] - 3, mid]))
  if (you) {
    const last = nodes.length - 1
    const from = x[last - 1] + 34
    const to = x[last] + NODE.w - 34
    const left = (from + to) / 2 - NODE.w / 2
    const low = NODE.second + NODE.h / 2
    const foot = NODE.top + NODE.h
    place(you, left, NODE.second)
    line(graph.down, `M${from} ${foot}V${low - 14}Q${from} ${low} ${from + 14} ${low}H${left - 3}`, [left - 3, low])
    line(graph.up, `M${left + NODE.w} ${low}H${to - 14}Q${to} ${low} ${to} ${low - 14}V${foot + 3}`, [to, foot + 3], true)
  }
  plane.style.width = `${Math.max(room, width)}px`
  plane.dataset.width = String(width)
  if (graph.active) follow(graph.active)
}

// On a small screen the canvas moves along, so that the step that works is in view.
function follow(node) {
  graph.active = node
  const room = $('canvas').clientWidth
  const extra = Math.max(0, Number(graph.plane.dataset.width) - room)
  const middle = node.offsetLeft + NODE.w / 2 - room / 2
  graph.plane.style.transform = `translateX(${-Math.min(extra, Math.max(0, middle))}px)`
}

async function travel(wire, target, mine, person) {
  follow(target)
  wire.classList.add('on')
  if (person) wire.classList.add('person')
  if (still.matches) return mine === turn
  const sheet = el('i', { className: person ? 'sheet person' : 'sheet' })
  sheet.style.offsetPath = `path('${wire.dataset.d}')`
  graph.plane.append(sheet)
  sheet.animate([{ offsetDistance: '0%' }, { offsetDistance: '100%' }], { duration: person ? 900 : 560, easing: TRAVEL, fill: 'forwards' })
  const ok = await rest(person ? 900 : 560, mine)
  sheet.remove()
  return ok
}

function status(text, kind) {
  $('pill').textContent = text
  $('pill').className = `pill ${kind}`
}

function waiting(n) {
  $('waiting').textContent = String(n)
  $('review').classList.toggle('on', n > 0)
}

function say(text) {
  if (!tour) $('live').textContent = text
}

function drawResult() {
  const said = el('p', { className: 'said' })
  const fields = el('dl', { className: 'fields' })
  const next = el('div', { className: 'next' })
  $('result').replaceChildren(said, fields, next)
  return { said, fields, next }
}

function addField([name, value], i, box) {
  const row = el('div', {}, el('dt', { textContent: name }), el('dd', { textContent: value }))
  row.dataset.name = name
  row.style.animationDelay = `${i * 130}ms`
  box.append(row)
}

async function runStep(i, job, panel, mine) {
  const [, who, text, more = {}] = job.steps[i]
  const node = graph.nodes[i]
  node.className = 'node busy'
  follow(node)
  panel.said.textContent = text
  panel.said.className = 'said'
  if (who === 'AI') $('paper').classList.add('reading')
  if (more.fields) more.fields.forEach((f, k) => addField(f, k, panel.fields))
  const ok = await rest(who === 'AI' ? 1150 : 800, mine)
  if (mine !== turn) return false
  $('paper').classList.remove('reading')
  node.className = more.bad ? 'node bad' : 'node done'
  if (more.bad) {
    panel.said.className = 'said bad'
    $('paper').classList.add('found')
    for (const row of panel.fields.children) row.classList.toggle('bad', row.dataset.name === more.bad)
  }
  return ok
}

async function play(job) {
  const mine = ++turn
  current = job
  for (const b of $('jobs').children) b.setAttribute('aria-pressed', String(b.job === job))
  $('name').textContent = job.name
  $('live').textContent = ''
  hideGhost()
  waiting(0)
  status('Running', 'run')
  drawPaper(job.paper)
  drawGraph(job)
  const panel = drawResult()
  const last = job.steps.length - 1
  for (let i = 0; i <= last; i++) {
    if (job.ask && i === last) break
    if (i && !(await travel(graph.straight[i - 1], graph.nodes[i], mine))) return
    if (!(await runStep(i, job, panel, mine))) return
  }
  if (job.ask) await askPerson(job, panel, mine)
  else await finish(job.end, job, panel, mine, false)
}

async function askPerson(job, panel, mine) {
  const { ask } = job
  if (!(await travel(graph.down, graph.you, mine, true))) return
  graph.you.className = 'node person now'
  status('Needs you', 'you')
  waiting(1)
  const form = el('form', { className: 'decide' }, el('p', { textContent: ask.question }))
  let input
  if (ask.input) {
    input = el('input', { type: 'text', value: ask.input[1], maxLength: 20, required: true, autocomplete: 'off' })
    form.append(el('label', {}, ask.input[0], input))
  }
  ask.choices.forEach((choice, i) => {
    const button = el('button', { type: 'submit', textContent: choice.button, className: i ? 'second' : 'first' })
    if (choice.stops) button.formNoValidate = true
    button.choice = choice
    form.append(button)
  })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const { choice } = event.submitter ?? form.querySelector('button')
    decide(choice, job, panel, form, input?.value.trim())
  })
  panel.next.append(form)
  say(`Needs you. ${panel.said.textContent} ${ask.question}`)
  if (tour) await showHow(form, mine)
}

async function decide(choice, job, panel, form, typed) {
  const mine = ++turn
  const byHand = form.contains(document.activeElement)
  hideGhost()
  form.remove()
  waiting(0)
  status('Running', 'run')
  graph.you.className = 'node person done'
  const row = panel.fields.querySelector('.bad')
  if (choice.change && row) {
    const value = row.querySelector('dd')
    value.replaceChildren(el('s', { textContent: value.textContent }), ` ${choice.change === true ? typed : choice.change}`)
    row.className = 'changed'
  }
  panel.said.className = 'said person'
  panel.said.textContent = `You decided: ${choice.button}`
  if (!choice.stops) {
    const last = job.steps.length - 1
    if (!(await travel(graph.up, graph.nodes[last], mine, true))) return
    graph.nodes[last].className = 'node busy'
    if (!(await rest(700, mine))) return
    graph.nodes[last].className = 'node done'
  }
  await finish(choice.end, job, panel, mine, byHand)
}

async function finish(text, job, panel, mine, byHand) {
  $('runs').textContent = String(++runs)
  status('Finished', 'ok')
  const again = el('button', { type: 'button', className: 'again', textContent: 'Run it again', onclick: () => play(job) })
  const box = el('div', { className: 'end', tabIndex: -1 }, el('p', { textContent: text }), again)
  panel.next.replaceChildren(box)
  say(text)
  if (byHand) box.focus({ preventScroll: true })
  if (!tour || !(await rest(3400, mine)) || !tour) return
  play(JOBS[(JOBS.indexOf(job) + 1) % JOBS.length])
}

/* ---- the tour: it plays by itself until somebody takes over ---- */

const ghost = $('ghost')
function hideGhost() { ghost.classList.remove('on', 'press') }

async function showHow(form, mine) {
  const button = form.querySelector('button')
  if (!(await rest(1500, mine)) || !tour) return
  const app = $('app').getBoundingClientRect()
  const goal = button.getBoundingClientRect()
  const x = goal.left - app.left + goal.width * 0.72
  const y = goal.top - app.top + goal.height * 0.6
  ghost.classList.add('on')
  ghost.animate([{ transform: `translate(${x + 190}px, ${y + 90}px)` }, { transform: `translate(${x}px, ${y}px)` }], { duration: 1000, easing: TRAVEL, fill: 'forwards' })
  if (!(await rest(1350, mine)) || !tour) return hideGhost()
  ghost.classList.add('press')
  button.classList.add('pressed')
  if (!(await rest(260, mine)) || !tour) return hideGhost()
  form.requestSubmit(button)
}

function setTour(on) {
  tour = on
  $('tour').textContent = on ? 'Pause' : 'Play'
  if (!on) hideGhost()
}
function takeOver() { if (tour) setTour(false) }

for (const job of JOBS) {
  const button = el('button', { type: 'button', textContent: job.name, onclick: () => { takeOver(); play(job) } })
  button.job = job
  $('jobs').append(button)
}
$('tour').hidden = still.matches
$('tour').addEventListener('click', () => {
  const on = !tour
  setTour(on)
  if (on) play(current)
})
const screen = document.querySelector('.work')
screen.addEventListener('pointerdown', takeOver)
screen.addEventListener('focusin', takeOver)
screen.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse' && $('waiting').textContent === '1') takeOver() })

new ResizeObserver(layout).observe($('canvas'))
let started = false
new IntersectionObserver(([entry]) => {
  onScreen = entry.isIntersecting
  if (onScreen && !started) { started = true; play(current) }
}, { threshold: 0.15 }).observe($('app'))

/* ---- the picture of what comes in and what goes out ---- */

const flow = $('flow')
const lanes = svg('svg', { class: 'lanes', 'aria-hidden': 'true' })
flow.prepend(lanes)
let paths = { in: [], out: [] }

function drawLanes() {
  const box = flow.getBoundingClientRect()
  const hub = flow.querySelector('.hub').getBoundingClientRect()
  lanes.replaceChildren()
  paths = { in: [], out: [] }
  if (getComputedStyle(lanes).display === 'none') return
  const y = hub.top - box.top + hub.height / 2
  const lane = (x1, y1, x2, y2, side, item) => {
    const bend = (x2 - x1) / 2
    const d = `M${x1} ${y1}C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`
    lanes.append(svg('path', { d }), svg('path', { class: 'tip', d: `M${x2 - 7} ${y2 - 5} ${x2} ${y2}l-7 5` }))
    paths[side].push({ d, item })
  }
  const centre = (r) => r.top - box.top + r.height / 2
  const spread = (i, n) => y + (i - (n - 1) / 2) * 26
  const ins = [...flow.querySelectorAll('.in li')]
  const outs = [...flow.querySelectorAll('.out li')]
  ins.forEach((li, i) => { const r = li.getBoundingClientRect(); lane(r.right - box.left + 6, centre(r), hub.left - box.left - 5, spread(i, ins.length), 'in', li) })
  outs.forEach((li, i) => { const r = li.getBoundingClientRect(); lane(hub.right - box.left + 6, spread(i, outs.length), r.left - box.left - 5, centre(r), 'out', li) })
}
new ResizeObserver(drawLanes).observe(flow)
document.fonts?.ready.then(drawLanes)

const pause = (ms) => new Promise((r) => setTimeout(r, ms))
async function send({ d }, person) {
  const sheet = el('i', { className: person ? 'sheet person' : 'sheet' })
  sheet.style.offsetPath = `path('${d}')`
  flow.append(sheet)
  await sheet.animate([{ offsetDistance: '0%' }, { offsetDistance: '100%' }], { duration: 1300, easing: TRAVEL, fill: 'forwards' }).finished
  sheet.remove()
}
let flowing = false
async function oneThrough(n) {
  if (!paths.in.length) return
  const [ai, code, you] = flow.querySelectorAll('.hub li')
  const person = n % 3 === 2 // some of the work needs a decision
  await send(paths.in[(n * 2) % 5])
  for (const step of person ? [ai, code, you] : [ai, code]) {
    step.classList.add('lit')
    await pause(step === you ? 900 : 420)
    step.classList.remove('lit')
  }
  if (!paths.out.length) return
  const out = paths.out[(n * 3 + 1) % 5]
  await send(out, person)
  out.item.classList.add('lit')
  await pause(900)
  out.item.classList.remove('lit')
}
if (!still.matches) {
  let n = 0
  new IntersectionObserver(async ([entry]) => {
    const start = entry.isIntersecting && !flowing
    flowing = entry.isIntersecting
    if (!start) return
    // twelve go through each time it comes into view, then the picture stands still
    for (let i = 0; i < 12 && flowing; i++) {
      if (!document.hidden) oneThrough(n++)
      await pause(1250)
    }
  }, { threshold: 0.4 }).observe(flow)

  /* ---- the sentence that types itself, once ---- */
  const typed = $('typed')
  const words = typed.textContent
  new IntersectionObserver(async ([entry], observer) => {
    if (!entry.isIntersecting) return
    observer.disconnect()
    const rest = el('span', { className: 'untyped', textContent: words })
    const done = document.createTextNode('')
    typed.replaceChildren(done, rest)
    for (let i = 0; i <= words.length; i += 2) {
      done.data = words.slice(0, i)
      rest.textContent = words.slice(i)
      await pause(26)
    }
    typed.textContent = words
  }, { threshold: 1 }).observe(typed)
}

/* ---- copy the commands ---- */

if (navigator.clipboard) {
  const copy = $('copy')
  copy.hidden = false
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('commands').textContent)
      copy.textContent = 'Copied'
    } catch {
      copy.textContent = 'Select the text and copy it'
    }
    setTimeout(() => { copy.textContent = 'Copy the commands' }, 2500)
  })
}
