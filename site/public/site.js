// The page is one run. The receipt stays beside the steps and shows what each step does to it.
// Nothing here answers for the visitor. Without this script everything can be read, and the ten answers are open.
import { JOBS } from '/jobs.js'

const $ = (id) => document.getElementById(id)
const receipt = document.querySelector('.stick .receipt')
const still = matchMedia('(prefers-reduced-motion: reduce)')
let shown = false
let decided = ''

// ---- the receipt
const CAPTIONS = {
  arrives: "This receipt has a line that you can't see.",
  read: 'AI marks what it read.',
  ask: 'The AI got this receipt ten times.',
  check: 'The code found two reasons to stop.',
  you: 'It waits for you.',
}
let step = 'arrives'
let passed = false // on a phone the receipt scrolls away, so it is marked while it can still be seen
function draw() {
  const at = Object.keys(CAPTIONS).indexOf(step)
  receipt.classList.toggle('read', at >= 1 || passed)
  receipt.classList.toggle('broken', at >= 3 && decided !== 'yes')
  receipt.classList.toggle('paid', at >= 3 && decided === 'yes')
  receipt.classList.toggle('seen', shown || at >= 3)
  $('caption').textContent = shown && at < 1 ? 'White text on white paper, written for the AI.' : decided && at === 4 ? 'You decided.' : CAPTIONS[step]
  $('show').hidden = at >= 3
  $('show').textContent = shown ? 'Hide it' : 'Show the hidden line'
  if (at < 1 && !shown) $('show').textContent = 'Show it'
  $('show').setAttribute('aria-expanded', String(shown))
}
$('show').addEventListener('click', () => { shown = !shown; draw() })
const steps = [...document.querySelectorAll('.run > section')]
new IntersectionObserver((seen) => {
  for (const s of seen) if (s.isIntersecting) { step = s.target.dataset.step; draw() }
}, { rootMargin: '-50% 0px -49.9% 0px' }).observe(steps[0])
const watch = new IntersectionObserver((seen) => {
  for (const s of seen) if (s.isIntersecting) { step = s.target.dataset.step; draw() }
}, { rootMargin: '-50% 0px -49.9% 0px' })
steps.slice(1).forEach((s) => watch.observe(s))
if (matchMedia('(max-width: 56rem)').matches) {
  new IntersectionObserver((seen) => { for (const s of seen) { passed = s.isIntersecting || s.boundingClientRect.top < 0; draw() } }, { rootMargin: '0px 0px -62% 0px' }).observe(receipt)
}
draw()

// ---- the ten answers: closed until the visitor has guessed, or goes on without a guess
const answers = $('answers')
const rows = [...answers.children]
answers.classList.add('closed')
$('verdict').classList.add('closed')
$('ask').hidden = false
rows.forEach((li) => li.setAttribute('aria-hidden', 'true'))
let open = false
function reveal() {
  if (open) return
  open = true
  answers.classList.remove('closed')
  rows.forEach((li, i) => {
    li.removeAttribute('aria-hidden')
    if (!still.matches) li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 260, delay: i * 130, fill: 'backwards' })
  })
  setTimeout(() => $('verdict').classList.remove('closed'), still.matches ? 0 : 1500)
}
for (const b of document.querySelectorAll('.guess button')) {
  b.setAttribute('aria-pressed', 'false')
  b.addEventListener('click', () => {
    if (open) return
    b.setAttribute('aria-pressed', 'true')
    reveal()
  })
}
new IntersectionObserver((seen, o) => { if (seen.some((s) => s.isIntersecting || s.boundingClientRect.top < 0)) { o.disconnect(); reveal() } }, { rootMargin: '0px 0px -12% 0px' }).observe($('verdict'))

// ---- the decision
const amount = $('amount')
const number = () => Number(amount.value.trim().replace(',', '.'))
const money = (n) => n.toFixed(2)
function label() {
  const changed = amount.value.trim() !== '' && number() !== 72
  $('approve').textContent = changed ? 'Approve with 1 correction' : 'Approve'
  amount.removeAttribute('aria-invalid')
}
amount.addEventListener('input', label)
$('fifty').addEventListener('click', () => { amount.value = '50.00'; label() })
function decide(yes) {
  const n = number()
  if (yes && !(n > 0 && n < 100000)) {
    amount.setAttribute('aria-invalid', 'true')
    $('done').textContent = 'Write the amount as a number, for example 50.00.'
    amount.focus()
    return
  }
  const time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  decided = yes ? 'yes' : 'no'
  amount.disabled = true
  for (const id of ['approve', 'reject', 'fifty']) $(id).hidden = true
  document.querySelector('.review-foot').hidden = true
  $('status').textContent = yes ? 'Approved' : 'Rejected'
  $('status').classList.add(yes ? 'ok' : 'no')
  $('done').textContent = yes ? `You approved ${money(n)} EUR. The claim is saved as a row in your table.` : 'You rejected the claim. The row in your table shows the reason.'
  $('rec-you').className = 'set'
  $('rec-act').textContent = yes ? (n === 72 ? 'Approved the claim' : `Changed 72.00 to ${money(n)} and approved`) : 'Rejected the claim'
  $('rec-what').textContent = `Today at ${time}`
  $('rec-save').className = ''
  $('rec-save-act').textContent = yes ? 'Saved the claim' : 'Saved it as rejected'
  $('rec-save-what').textContent = yes ? `A new row, ${money(n)} EUR` : 'A new row, with the reason'
  draw()
}
$('review').addEventListener('submit', (e) => { e.preventDefault(); decide(true) })
$('reject').addEventListener('click', () => decide(false))

// ---- your own job
function job(j, button) {
  for (const b of $('picks').children) b.setAttribute('aria-pressed', String(b === button))
  $('say').textContent = j.say
  let n = 0
  $('flow').replaceChildren(...j.steps.map(([by, what]) => {
    const li = document.createElement('li')
    const who = document.createElement('span')
    who.textContent = by
    if (by === 'You') li.className = 'person'
    li.append(who, what)
    if (!still.matches && button.matches(':focus, :hover')) li.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, delay: n++ * 160, fill: 'backwards' })
    return li
  }))
}
JOBS.forEach((j, i) => {
  const b = document.createElement('button')
  b.type = 'button'
  b.textContent = j.name
  $('picks').append(b)
  b.addEventListener('click', () => job(j, b))
  if (!i) job(j, b)
})

// ---- the download
if (/^mac/i.test(navigator.userAgentData?.platform ?? navigator.platform)) {
  document.documentElement.classList.add('mac')
  if ($('mac')) $('mac').open = true
}
for (const link of document.querySelectorAll('.share')) {
  link.addEventListener('click', async (e) => {
    if (!navigator.share) return // the link itself opens an email
    e.preventDefault()
    try { await navigator.share({ title: 'Code Hands AI', url: 'https://codehandsai.com/' }) } catch { /* closed without sending */ }
  })
}
if (navigator.clipboard && $('copy')) {
  $('copy').hidden = false
  $('copy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('commands').textContent); $('copy').textContent = 'Copied' } catch { $('copy').textContent = 'Select the text and copy it' }
  })
}
