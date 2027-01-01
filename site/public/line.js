import { JOBS } from './jobs.js'
import { el, icon, still, whenSeen } from './draw.js'

// The line at the top of the page. Papers come in, AI reads them, code checks them, and most go straight on. A paper
// that is not right turns off to the visitor, who decides. The others do not wait for it, as in the app.

const stage = document.getElementById('line')
const track = stage.querySelector('.track')
const layer = document.getElementById('papers')
const card = document.getElementById('decision')
const pauseButton = document.getElementById('pause')
const SVG = 'http://www.w3.org/2000/svg'

// Papers with nothing wrong. Between them come the jobs that need an answer.
const GOOD = [['Receipt', '€38.00'], ['Order', '€180.00'], ['Invoice', '€92.50'], ['Claim', '€24.00'], ['Invoice', '€310.00']]
const ASK = ['Expenses', 'Invoices', 'Orders', 'Contracts', 'Support'].map((name) => JOBS.find((job) => job.name === name))
const PAPER = { Invoices: ['Invoice', '€140.00'], Contracts: ['Contract', '24 months'], Expenses: ['Receipt', '€72.00'], Orders: ['Order', '€225.00'], Support: ['Ticket', 'Urgent'] }

const path = (d) => { const p = document.createElementNS(SVG, 'path'); p.setAttribute('d', d); return p }
let road // the two ways through the stage, and how far along each stop is

function layout() {
  const W = stage.clientWidth
  const wide = W >= 720
  stage.classList.toggle('upright', !wide)
  const H = stage.clientHeight
  let straight, turn, back, at
  if (wide) {
    const c = Math.min(W, 1240)
    const x = (part) => Math.round((W - c) / 2 + c * part)
    const top = 56
    const low = top + 146
    const middle = x(0.6)
    const half = card.offsetWidth / 2
    const [fork, join] = [x(0.33), x(0.87)]
    straight = `M-90 ${top}H${W + 90}`
    turn = `M${fork} ${top}C${fork + 70} ${top} ${middle - half - 70} ${low} ${middle - half} ${low}H${middle}`
    back = `M${middle} ${low}H${middle + half}C${middle + half + 50} ${low} ${join - 60} ${top} ${join} ${top}`
    at = { read: [x(0.13), top], check: [x(0.27), top], you: [middle, low], done: [x(0.93), top], odd: [middle - half - 22, low + 34], fork: [fork, top], join: [join, top], hold: half + 46, along: 0 }
  } else {
    const x = 34
    const middle = Math.round((84 + W) / 2)
    const you = 356
    const half = card.offsetHeight / 2
    straight = `M${x} 0V${H}`
    turn = `M${x} 168C${x} 222 ${middle} 156 ${middle} 206V${you}`
    back = `M${middle} ${you}V${you + half}C${middle} ${you + half + 32} ${x} ${you + half + 8} ${x} ${you + half + 52}`
    at = { read: [x, 46], check: [x, 138], you: [middle, you], done: [x, H - 104], odd: [x, 168], fork: [x, 168], join: [x, you + half + 52], hold: half + 42, along: 1 }
  }
  const start = wide ? -90 : 0
  const end = wide ? W + 90 : H
  const before = at.fork[at.along] - start
  const turnLength = path(turn).getTotalLength()
  const backLength = path(back).getTotalLength()
  const good = path(straight)
  const ask = path(`${wide ? `M-90 56H${at.fork[0]}` : `M34 0V168`}${turn.replace(/^M\S+ \S+?(?=C)/, '')}${back.replace(/^M\S+ \S+?(?=[HV])/, '')}${wide ? `H${W + 90}` : `V${H}`}`)
  const read = at.read[at.along] - start
  const check = at.check[at.along] - start
  road = {
    good: { line: good, read, check, done: at.done[at.along] - start, end: end - start, join: at.join[at.along] - start },
    ask: { line: ask, read, check, hold: before + turnLength - at.hold, you: before + turnLength, join: before + turnLength + backLength },
  }
  road.soft = !wide
  road.ask.done = road.ask.join + (road.good.done - road.good.join)
  road.ask.end = ask.getTotalLength()
  track.setAttribute('viewBox', `0 0 ${W} ${H}`)
  track.replaceChildren(good.cloneNode(), path(turn + back.replace(/^M\S+ \S+?(?=[HV])/, '')))
  for (const stop of stage.querySelectorAll('.station')) {
    const [x, y] = at[stop.dataset.stop]
    stop.style.transform = `translate(${x}px, ${y}px)`
  }
  card.style.left = `${at.you[0]}px`
  card.style.top = `${at.you[1]}px`
  for (const p of papers) place(p)
}

/* ---- papers ---- */

const papers = []
let clock = 0
let finished = 0
let asked = 0
let nextGood = 0
let nextAsk = 0
let turnOf = 1

function makePaper(job) {
  const [title, value] = job ? PAPER[job.name] : GOOD[nextGood++ % GOOD.length]
  const node = el('div', { className: 'sheet' }, el('b', { textContent: title }), el('i'), el('i'), el('span', { textContent: value }), el('em'))
  layer.append(node)
  const p = { job, node, s: 0, way: job ? 'ask' : 'good', from: 0, to: 0, began: 0, lasts: 0 }
  papers.push(p)
  return p
}
function place(p) {
  const { x, y } = road[p.way].line.getPointAtLength(p.s)
  p.node.style.transform = `translate(${x}px, ${y}px)`
  // On a phone the line starts and ends on the page, so a paper comes and goes softly.
  p.node.style.setProperty('--there', road.soft ? Math.min(1, p.s / 42, (road[p.way].end - p.s) / 42) : 1)
}
const SPEED = 215
function go(p, goal, then) {
  p.goal = goal
  p.from = p.s
  p.began = clock
  p.lasts = Math.max(0.5, Math.abs(road[p.way][goal] - p.s) / SPEED + 0.25)
  p.then = then
}
function wait(p, seconds, then) {
  p.goal = undefined
  p.began = clock
  p.lasts = seconds
  p.then = then
}
function badge(p, name) { p.node.querySelector('em').replaceChildren(icon(name)); p.node.classList.add('marked') }
function remove(p) { p.node.remove(); papers.splice(papers.indexOf(p), 1) }

function enter(job) {
  const p = makePaper(job)
  place(p)
  go(p, 'read', () => {
    p.node.classList.add('reading')
    wait(p, 1, () => {
      p.node.classList.replace('reading', 'read')
      go(p, 'check', () => wait(p, 0.5, () => {
        if (!job) { badge(p, 'check'); return leave(p) }
        p.node.classList.add('odd')
        badge(p, 'ask')
        if (guest) go(p, 'hold', () => { p.holding = true; if (!guest) invite(p) })
        else invite(p)
      }))
    })
  })
  return p
}
function leave(p) {
  go(p, 'done', () => { finished += 1; tell(); go(p, 'end', () => remove(p)) })
}
function invite(p) {
  guest = p
  p.holding = false
  go(p, 'you', () => open(p))
}

/* ---- the question ---- */

let guest // the paper that is at the visitor, or on its way there
let waitingSince
let touched = false
const pointer = stage.querySelector('.pointer')

function open(p) {
  const { job } = p
  asked += 1
  tell()
  p.node.classList.add('away')
  card.replaceChildren(
    el('p', { className: 'from' }, el('span', { textContent: job.paper.title }), job.name),
    el('h2', { className: 'question', textContent: job.question }),
    el('p', { className: 'because', textContent: job.why }),
    el('div', { className: 'choices' }, ...job.choices.map((c) => el('button', { type: 'button', className: 'app-btn', textContent: c.button, onclick: () => { touched = true; answer(p, c, true) } }))))
  card.classList.add('open')
  card.inert = false
  waitingSince = clock
}
function answer(p, choice, byVisitor) {
  waitingSince = undefined
  pointer.setAttribute('class', 'pointer')
  card.replaceChildren(
    el('p', { className: 'from' }, el('span', { textContent: p.job.paper.title }), p.job.name),
    el('h2', { className: 'question result' }, icon(choice.stops ? 'x' : 'check'), choice.done),
    el('p', { className: 'because', textContent: choice.short ?? choice.end }))
  if (still) card.append(el('div', { className: 'choices' }, el('button', { type: 'button', className: 'app-btn', textContent: 'Next paper', onclick: () => { remove(p); showStill() } })))
  if (byVisitor) { card.focus({ preventScroll: true }); if (paused) setPaused(false) }
  if (still) return
  wait(p, 1.9, () => release(p, choice))
}
// When a paper on the straight line will be where the two ways join.
function reachesJoin(p) {
  const { check, join, done } = road.good
  if (p.goal === 'done') return p.began + p.lasts * ((join - p.from) / (done - p.from))
  if (p.goal === 'end' || p.goal === 'read' || p.s < check - 1 && p.goal !== 'check') return Infinity
  const onward = ((done - check) / SPEED + 0.25) * ((join - check) / (done - check))
  return p.began + p.lasts + (p.goal === 'check' ? 0.5 : 0) + onward
}
function release(p, choice) {
  // Let a paper on the straight line pass first, so that two never meet where the ways join.
  const way = road.ask
  const mine = clock + (way.join - way.you) / (way.done - way.you) * ((way.done - way.you) / SPEED + 0.25)
  const meets = !choice.stops && papers.some((q) => q.way === 'good' && Math.abs(reachesJoin(q) - mine) < 0.7)
  if (meets) return wait(p, 0.25, () => release(p, choice))
  card.classList.remove('open')
  card.inert = true
  p.node.classList.remove('away', 'odd')
  badge(p, choice.stops ? 'x' : 'check')
  guest = undefined
  if (choice.stops) { p.node.classList.add('dropped'); wait(p, 0.7, () => remove(p)) } else leave(p)
  const next = papers.find((q) => q.holding)
  if (next) invite(next)
}
for (const type of ['pointerenter', 'pointerdown', 'focusin']) card.addEventListener(type, () => { touched = true; pointer.setAttribute('class', 'pointer') })

const tally = document.getElementById('tally')
function tell() { tally.replaceChildren(el('span', { textContent: String(finished) }), ' finished, ', el('span', { textContent: String(asked) }), asked === 1 ? ' question for you' : ' questions for you') }

/* ---- time ---- */

let paused = false
let seen = true
let last
let nextEntry = 0
function frame(now) {
  requestAnimationFrame(frame)
  const passed = Math.min(0.05, (now - (last ?? now)) / 1000)
  last = now
  if (paused || !seen) return
  clock += passed
  if (clock >= nextEntry) {
    nextEntry = clock + 2.7
    const open_ = papers.filter((p) => p.job).length
    turnOf += 1
    enter(turnOf % 3 === 0 && open_ < 2 ? ASK[nextAsk++ % ASK.length] : undefined)
  }
  for (const p of [...papers]) {
    const part = Math.min(1, (clock - p.began) / p.lasts)
    if (p.goal) {
      const e = part < 0.5 ? 2 * part * part : 1 - 2 * (1 - part) * (1 - part)
      // Nearly even, with a soft start and stop.
      p.s = p.from + (road[p.way][p.goal] - p.from) * (0.55 * part + 0.45 * e)
      place(p)
    }
    if (part === 1 && p.then) { const { then } = p; p.then = undefined; then() }
  }
  // Nobody answered: a pointer shows how it goes. It never comes back once the visitor has used the card.
  if (waitingSince !== undefined && !touched) {
    const since = clock - waitingSince
    if (since > 5) pointer.classList.add('there')
    if (since > 6.1) pointer.classList.add('press')
    if (since > 6.4) answer(guest, guest.job.choices[0])
  }
}
function setPaused(value) {
  paused = value
  pauseButton.setAttribute('aria-label', value ? 'Play the animation' : 'Pause the animation')
  pauseButton.replaceChildren(icon(value ? 'play' : 'pause'))
  stage.classList.toggle('paused', value)
}

/* ---- start with something to look at: a question is open, and papers are on their way ---- */

function put(job, goal, classes) {
  const p = makePaper(job)
  p.s = road[p.way][goal]
  p.node.classList.add(...classes)
  place(p)
  return p
}
function showStill() {
  guest = put(ASK[nextAsk++ % ASK.length], 'you', ['read'])
  open(guest)
}
card.replaceChildren(el('p', { textContent: ' ' }))
layout()
const first = put(ASK[nextAsk++], 'you', ['read', 'odd'])
badge(first, 'ask')
guest = first
open(first)
layout()
new ResizeObserver(layout).observe(stage)
document.fonts?.ready.then(layout)
stage.classList.add('ready')

if (still) {
  badge(put(undefined, 'done', ['read']), 'check')
  put(undefined, 'read', ['reading'])
  pauseButton.hidden = true
  tally.hidden = true
} else {
  const ahead = put(undefined, 'check', ['read'])
  badge(ahead, 'check')
  leave(ahead)
  nextEntry = 0.3
  whenSeen(stage, (value) => { seen = value }, { always: true })
  pauseButton.addEventListener('click', () => setPaused(!paused))
  setPaused(false)
  requestAnimationFrame(frame)
}
