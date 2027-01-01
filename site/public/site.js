// The first screen: the engine at work. Pick a system, then press one of its hard cases.
// The steps, the arrows and the path of each case come from systems.js, which is taken from the repository.
// Nothing moves before the visitor acts.
;(function () {
  'use strict'
  document.documentElement.classList.add('js')
  var SYS = window.CODEHANDS_SYSTEMS
  var demo = document.getElementById('demo')
  if (!SYS || !demo) return

  var NS = 'http://www.w3.org/2000/svg'
  var REPO = 'https://github.com/ZeeshanAdilButt/codehands-ai/blob/main/blueprints/'
  var STEP_MS = 560
  var WORD = { trigger: 'Trigger', agent: 'Agent', 'long-agent': 'Long agent', route: 'Route', decision: 'Decision', 'for-each': 'Loop', wait: 'Wait', code: 'Code', review: 'Person', action: 'Action' }
  var TIP = { trigger: 'a trigger, it starts the run', agent: 'an agent, AI does this step', 'long-agent': 'a long-running agent, AI does this step', route: 'a route, AI picks the way', decision: 'a decision, made by a rule in code', 'for-each': 'a loop, once for each item', wait: 'a wait, the run rests here or hands over to another workflow', code: 'code, the same result every time', review: 'a review, a person decides here', action: 'an action, it changes another system' }
  var ICON = { trigger: 'trigger', agent: 'ai', 'long-agent': 'long', route: 'route', decision: 'decision', 'for-each': 'loop', wait: 'wait', code: 'code', review: 'person', action: 'action' }
  var KINDS = ['trigger', 'agent', 'long-agent', 'route', 'decision', 'for-each', 'wait', 'code', 'review', 'action']
  var IDLE_TIP = 'Point at a step to see its kind.'

  var els = {
    jobs: Array.prototype.slice.call(document.querySelectorAll('#jobs .job')),
    problem: document.getElementById('sys-problem'),
    legend: document.getElementById('legend'),
    map: document.getElementById('map'),
    svg: document.getElementById('map-svg'),
    tip: document.getElementById('map-tip'),
    cases: document.getElementById('cases'),
    out: document.getElementById('runout'),
  }
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  var current = 0, timers = [], nodeEls = {}, edgeEls = {}, caseBtns = []
  var lit = { nodes: [], edges: [], now: null }
  var pen = document.createElement('canvas').getContext && document.createElement('canvas').getContext('2d')
  var family = window.getComputedStyle(document.body).fontFamily

  function later(fn, ms) { timers.push(window.setTimeout(fn, ms)) }
  function clearTimers() { timers.forEach(function (id) { window.clearTimeout(id) }); timers = [] }
  function el(tag, cls, text) {
    var node = document.createElement(tag)
    if (cls) node.className = cls
    if (text != null) node.textContent = text
    return node
  }
  function svgEl(tag, attrs) {
    var node = document.createElementNS(NS, tag)
    for (var k in attrs) node.setAttribute(k, attrs[k])
    return node
  }
  // One drawn icon for each kind of step, the same on the whole page.
  function icon(name, cls) {
    var s = svgEl('svg', { 'class': 'ic' + (cls ? ' ' + cls : ''), viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' })
    s.appendChild(svgEl('use', { href: '#i-' + name }))
    return s
  }
  function look(kind) { return kind === 'agent' || kind === 'long-agent' || kind === 'route' ? 'ai' : kind === 'review' ? 'you' : kind === 'wait' ? 'wait' : kind === 'trigger' ? 'start' : 'code' }
  function widthOf(text, size) {
    if (!pen) return text.length * size * 0.56
    pen.font = '500 ' + size + 'px ' + family
    return pen.measureText(text).width
  }
  // A long name is cut into two lines of about the same length.
  function twoLines(text) {
    var best = text.length, at = -1
    for (var i = 0; i < text.length; i++) {
      if (text.charAt(i) !== ' ') continue
      var longer = Math.max(i, text.length - i - 1)
      if (longer < best) { best = longer; at = i }
    }
    return at < 0 ? [text] : [text.slice(0, at), text.slice(at + 1)]
  }

  // Where each box stands: the row is the longest way from the start, and a side branch moves one column to the right.
  function place(sys) {
    var ids = sys.nodes.map(function (n) { return n[0] })
    var edges = sys.edges.map(function (e) { var p = e.split(' -> '); return [p[0].split('.')[0], p[1]] })
    var next = {}
    ids.forEach(function (id) { next[id] = [] })
    edges.forEach(function (e) { next[e[0]].push(e[1]) })
    var state = {}, order = [], post = [], parent = {}, back = {}
    ;(function walk(id) {
      state[id] = 1
      order.push(id)
      next[id].forEach(function (to) {
        if (state[to] === 1) back[id + '>' + to] = true
        else if (!state[to]) { parent[to] = id; walk(to) }
      })
      state[id] = 2
      post.push(id)
    })(ids[0])
    var row = {}
    ids.forEach(function (id) { row[id] = 0 })
    post.slice().reverse().forEach(function (id) {
      next[id].forEach(function (to) { if (!back[id + '>' + to]) row[to] = Math.max(row[to], row[id] + 1) })
    })
    var free = {}, col = {}, cols = 0, rows = 0
    order.forEach(function (id) {
      var c = Math.max(parent[id] ? col[parent[id]] : 0, free[row[id]] || 0)
      col[id] = c
      free[row[id]] = c + 1
      cols = Math.max(cols, c + 1)
      rows = Math.max(rows, row[id] + 1)
    })
    return { col: col, row: row, edges: edges, back: back, cols: cols, rows: rows }
  }

  // The drawing is made for the size of its pane. Every column has a lane for its lines and room for its names,
  // so a line never runs through a box or a name.
  function draw(sys) {
    var p = place(sys)
    var w = els.map.clientWidth || 320, h = els.map.clientHeight || 420
    var dy = Math.max(15, Math.min(72, (h - 28) / Math.max(p.rows - 1, 1)))
    var r = Math.max(5.5, Math.min(11, dy * 0.32))
    var LANE = 8, GAP = 8, AFTER = 12
    var fixed = LANE + r * 2 + GAP + AFTER
    var size = Math.min(13, dy * 0.6), limit = Infinity, need
    // A name longer than the limit is written on two lines. The limit goes down until every column has room.
    function linesOf(text) { return widthOf(text, size) > limit ? twoLines(text) : [text] }
    function fit() {
      need = []
      sys.nodes.forEach(function (n) {
        var width = Math.max.apply(null, linesOf(n[1]).map(function (t) { return widthOf(t, size) }))
        need[p.col[n[0]]] = Math.max(need[p.col[n[0]]] || 0, width)
      })
      return need.reduce(function (a, b) { return a + b }, 0) + p.cols * fixed + 4
    }
    if (fit() > w) {
      size = Math.min(size, 11.5, (dy - 2) / 2.25)
      var tries = [170, 150, 130, 115, 100, 85, 0]
      for (var t = 0; t < tries.length; t++) { limit = tries[t]; if (fit() <= w) break }
      if (fit() > w) { size = size * Math.max(0.6, (w - p.cols * fixed - 4) / (fit() - p.cols * fixed - 4)); fit() }
    }
    function total() { return need.reduce(function (a, b) { return a + b }, 0) + p.cols * fixed + 4 }
    var spare = Math.max(0, w - total()) / p.cols
    var colX = [], x = 4
    for (var c = 0; c < p.cols; c++) { colX[c] = x + LANE + r; x += fixed + need[c] + Math.min(spare, 70) }
    function lane(c) { return colX[c] - r - LANE }
    var at = {}
    sys.nodes.forEach(function (n) { at[n[0]] = { x: colX[p.col[n[0]]], y: 14 + p.row[n[0]] * dy } })

    els.svg.textContent = ''
    els.svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h)
    nodeEls = {}; edgeEls = {}
    p.edges.forEach(function (e) {
      var a = at[e[0]], b = at[e[1]], ca = p.col[e[0]], cb = p.col[e[1]], span = p.row[e[1]] - p.row[e[0]], d
      if (span > 0 && !p.back[e[0] + '>' + e[1]]) {
        var y1 = a.y + dy / 2, y2 = b.y - dy / 2
        if (span === 1) d = ca === cb ? 'M' + a.x + ' ' + (a.y + r) + 'V' + (b.y - r) : 'M' + a.x + ' ' + (a.y + r) + 'V' + y1 + 'H' + b.x + 'V' + (b.y - r)
        else d = 'M' + a.x + ' ' + (a.y + r) + 'V' + y1 + 'H' + lane(Math.max(ca, cb)) + 'V' + y2 + 'H' + b.x + 'V' + (b.y - r)
      } else if (ca === cb) {
        d = 'M' + (a.x - r) + ' ' + a.y + 'H' + lane(ca) + 'V' + b.y + 'H' + (b.x - r)
      } else {
        d = 'M' + (a.x - r) + ' ' + a.y + 'H' + lane(ca) + 'V' + (b.y - dy / 2) + 'H' + b.x + 'V' + (b.y - r)
      }
      var path = svgEl('path', { d: d, 'class': 'e' })
      els.svg.appendChild(path)
      edgeEls[e[0] + '>' + e[1]] = path
    })
    sys.nodes.forEach(function (n) {
      var a = at[n[0]], kind = look(n[2])
      var g = svgEl('g', { 'class': 'n n-' + kind, transform: 'translate(' + a.x + ' ' + a.y + ')', tabindex: '-1', role: 'img', 'aria-label': n[1] + ': ' + TIP[n[2]] })
      g.appendChild(svgEl('circle', { r: r + 5, 'class': 'halo' }))
      if (kind === 'you') g.appendChild(svgEl('circle', { r: r, 'class': 'shape' }))
      else g.appendChild(svgEl('rect', { x: -r, y: -r, width: r * 2, height: r * 2, rx: r * 0.42, 'class': 'shape' }))
      var gs = r * 1.6
      g.appendChild(svgEl('use', { href: '#i-' + ICON[n[2]], x: -gs / 2, y: -gs / 2, width: gs, height: gs, 'class': 'gi' }))
      var lines = linesOf(n[1])
      var text = svgEl('text', { 'class': 'lab', x: r + GAP, 'font-size': size.toFixed(2) })
      lines.forEach(function (t, i) {
        var span = svgEl('tspan', { x: r + GAP, y: ((i - (lines.length - 1) / 2) * size * 1.12 + size * 0.35).toFixed(2) })
        span.textContent = t
        text.appendChild(span)
      })
      g.appendChild(text)
      function say() { els.tip.textContent = n[1] + ': ' + TIP[n[2]] + '.' }
      function hush() { els.tip.textContent = IDLE_TIP }
      g.addEventListener('mouseenter', say); g.addEventListener('focus', say)
      g.addEventListener('mouseleave', hush); g.addEventListener('blur', hush)
      els.svg.appendChild(g)
      nodeEls[n[0]] = g
    })
    // One stop for the keyboard. The arrow keys move from step to step.
    var order = sys.nodes.map(function (n) { return nodeEls[n[0]] })
    order[0].setAttribute('tabindex', '0')
    order.forEach(function (g, i) {
      g.addEventListener('keydown', function (e) {
        var to = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? i - 1 : -1
        if (to < 0 || to >= order.length) return
        e.preventDefault()
        g.setAttribute('tabindex', '-1')
        order[to].setAttribute('tabindex', '0')
        order[to].focus()
      })
    })
    lit.edges.forEach(function (k) { if (edgeEls[k]) edgeEls[k].classList.add('on') })
    lit.nodes.forEach(function (id) { if (nodeEls[id]) nodeEls[id].classList.add('on') })
    if (lit.now && nodeEls[lit.now]) nodeEls[lit.now].classList.add('is-now')
    els.svg.classList.toggle('ran', lit.nodes.length > 0)
  }

  function legend(sys) {
    var count = {}
    sys.nodes.forEach(function (n) { count[n[2]] = (count[n[2]] || 0) + 1 })
    els.legend.textContent = ''
    KINDS.forEach(function (kind) {
      if (!count[kind]) return
      var li = el("li", "lgk-" + look(kind))
      li.appendChild(icon(ICON[kind]))
      li.appendChild(document.createTextNode(WORD[kind] + ' '))
      li.appendChild(el('b', '', String(count[kind])))
      els.legend.appendChild(li)
    })
  }

  function show(index) {
    clearTimers()
    current = index
    lit = { nodes: [], edges: [], now: null }
    var sys = SYS[index]
    els.jobs.forEach(function (b, i) { b.setAttribute('aria-pressed', i === index ? 'true' : 'false') })
    els.problem.textContent = sys.problem
    var sb = els.jobs[index], st = document.getElementById('sys-btn-t'), ss = document.getElementById('sys-btn-s')
    if (st && ss) { st.textContent = sb.firstChild.textContent; ss.textContent = sb.querySelector('small').textContent }
    els.tip.textContent = IDLE_TIP
    legend(sys)
    draw(sys)
    els.cases.textContent = ''
    caseBtns = sys.cases.map(function (c, i) {
      var b = el('button', 'case', c.t)
      b.type = 'button'
      b.setAttribute('aria-pressed', 'false')
      b.addEventListener('click', function () { load(i, false) })
      els.cases.appendChild(b)
      return b
    })
    // Nothing starts by itself: the first case is ready, and the visitor presses Run.
    load(0, false)
  }

  function light(sys, from, to) {
    if (!from) return
    if (edgeEls[from + '>' + to]) { lit.edges.push(from + '>' + to); return }
    // A path leaves out the loop box it passes through.
    sys.nodes.forEach(function (n) {
      if (edgeEls[from + '>' + n[0]] && edgeEls[n[0] + '>' + to]) { lit.edges.push(from + '>' + n[0], n[0] + '>' + to); lit.nodes.push(n[0]) }
    })
  }
  function paint() {
    Object.keys(nodeEls).forEach(function (id) {
      nodeEls[id].classList.toggle('on', lit.nodes.indexOf(id) >= 0)
      nodeEls[id].classList.toggle('is-now', lit.now === id)
    })
    Object.keys(edgeEls).forEach(function (k) { edgeEls[k].classList.toggle('on', lit.edges.indexOf(k) >= 0) })
    els.svg.classList.toggle('ran', lit.nodes.length > 0)
  }

  // The player: the visitor starts a case, the run moves through its real steps, and where a person
  // must decide the visitor decides. What follows each answer is read from the arrows of the workflow.
  var KWORD = { trigger: 'Start', agent: 'AI', 'long-agent': 'AI', route: 'AI', decision: 'Rule in code', 'for-each': 'Loop', wait: 'Wait', code: 'Code', review: 'Person', action: 'Action' }
  function after(sys, id, exit) {
    var to = null
    sys.edges.forEach(function (e) { var p = e.split(' -> '); if (p[0] === id + '.' + exit) to = p[1] })
    return to
  }
  function load(ci, playNow) {
    clearTimers()
    demo.classList.remove('map-open')
    var sys = SYS[current], c = sys.cases[ci], byId = {}
    sys.nodes.forEach(function (n) { byId[n[0]] = n })
    caseBtns.forEach(function (b, i) { b.setAttribute('aria-pressed', i === ci ? 'true' : 'false') })
    lit = { nodes: [], edges: [], now: null }
    paint()
    demo.setAttribute('data-state', 'idle')
    var total = c.path.length
    els.out.textContent = ''
    els.out.appendChild(el('p', 'case-say', c.say))
    var pl = el('div', 'pl')
    var track = el('ol', 'trk')
    track.setAttribute('aria-hidden', 'true')
    var segs = c.path.map(function (id) { var li = el('li', 'sg sg-' + look(byId[id][2])); track.appendChild(li); return li })
    var now = el('p', 'now')
    var nowIcon = el('span', 'now-i'), nowKind = el('b', 'now-k'), nowText = el('span', 'now-t')
    now.appendChild(nowIcon); now.appendChild(nowKind); now.appendChild(nowText)
    function label(i) {
      var n = byId[c.path[i]]
      now.className = 'now now-' + look(n[2])
      nowIcon.textContent = ''
      nowIcon.appendChild(icon(ICON[n[2]]))
      nowKind.textContent = KWORD[n[2]]
      nowText.textContent = n[1]
    }
    label(0)
    now.classList.add('now-idle')
    pl.appendChild(now)
    pl.appendChild(track)
    var slot = el('div', 'pl-slot')
    var go = el('button', 'go')
    go.type = 'button'
    go.appendChild(icon('play'))
    go.appendChild(el('span', '', 'Run this case'))
    go.appendChild(el('small', '', total + ' steps'))
    slot.appendChild(go)
    pl.appendChild(slot)
    els.out.appendChild(pl)

    var names = el('details', 'names')
    names.appendChild(el('summary', '', 'See all ' + total + ' steps'))
    var trail = el('ol', 'trail'), answers = c.answers.slice()
    c.path.forEach(function (id, i) {
      var n = byId[id], li = el('li', 'tr-' + look(n[2]))
      li.appendChild(icon(ICON[n[2]]))
      var text = el('span', 'trail-t', n[1])
      if (n[2] === 'review' && answers.length && i < total - 1) text.appendChild(el('small', '', 'Answered in the test: ' + answers.shift() + '.'))
      li.appendChild(text)
      trail.appendChild(li)
    })
    names.appendChild(trail)
    names.appendChild(el('p', 'names-p', sys.problem))
    var link = el('a', 'case-link', 'See this case in the tests')
    link.href = REPO + sys.name + '/tests/cases.yaml'
    names.appendChild(link)
    els.out.appendChild(names)

    function again(text) {
      var b = el('button', 'again', text || 'Run again')
      b.type = 'button'
      b.addEventListener('click', function () { load(ci, true); var g = els.out.querySelector('.go, .dc-yes, .again'); if (g) g.focus() })
      return b
    }
    function step(i, prev) {
      var id = c.path[i]
      light(sys, prev, id)
      lit.nodes.push(id)
      lit.now = id
      paint()
      segs[i].classList.add('on')
      label(i)
      if (i + 1 < total) { if (reduced) step(i + 1, id); else later(function () { step(i + 1, id) }, STEP_MS) } else end(byId[id])
    }
    function end(n) {
      var waits = c.status === 'waiting', person = n[2] === 'review'
      var yes = person ? after(sys, n[0], 'approved') : null, no = person ? after(sys, n[0], 'rejected') : null
      var card = el('div', waits && person ? 'dc' : waits ? 'dc dc-wait' : 'dc dc-ok')
      card.appendChild(el('p', 'dc-k', 'Sample run, step ' + total + ' of ' + total))
      if (c.quote) {
        card.appendChild(el('p', 'dc-from', c.quote[0]))
        var q = el('p', 'dc-q'), at = c.quote[1].indexOf(c.quote[2])
        q.appendChild(document.createTextNode(c.quote[1].slice(0, at)))
        q.appendChild(el('mark', '', c.quote[2]))
        q.appendChild(document.createTextNode(c.quote[1].slice(at + c.quote[2].length)))
        card.appendChild(q)
      }
      card.appendChild(el('p', c.quote ? 'dc-t dc-t2' : 'dc-t', c.found || c.end))
      var foot = el('div', 'dc-f')
      card.appendChild(foot)
      if (waits && person && yes) {
        var thing = c.thing ? ' ' + c.thing : ''
        now.className = 'now now-you now-me'
        nowKind.textContent = 'You decide'
        nowText.textContent = c.as || ''
        foot.appendChild(el('p', 'dc-wait-l', 'Waiting for your decision'))
        var row = el('div', 'dc-btns'), not = el('button', 'dc-no', 'Reject' + thing), ok = el('button', 'dc-yes', 'Approve' + thing)
        ok.type = not.type = 'button'
        row.appendChild(ok); row.appendChild(not)
        foot.appendChild(row)
        var decide = function (approved) {
          var to = approved ? yes : no
          foot.textContent = ''
          var list = el('ol', 'dc-h')
          var a = el('li', approved ? 'h-ok' : 'h-no')
          a.appendChild(icon(approved ? 'ok' : 'no'))
          a.appendChild(el('span', '', approved ? 'You approved it.' : 'You rejected it.'))
          var b = el('li', to ? 'h-go' : 'h-end')
          b.appendChild(icon(to ? 'play' : 'stop'))
          b.appendChild(el('span', '', to ? 'The run goes on to the next step: ' + byId[to][1] + '.' : 'This path ends here. \u201c' + byId[yes][1] + '\u201d and the steps after it did not run.'))
          list.appendChild(a); list.appendChild(b)
          foot.appendChild(list)
          foot.appendChild(el('p', 'dc-rec', 'In the app, the answer is recorded with your name and the time.'))
          var r = again('Replay')
          foot.appendChild(r)
          demo.setAttribute('data-state', approved ? 'approved' : 'rejected')
          if (to) { light(sys, n[0], to); lit.nodes.push(to); lit.now = to; paint() }
          r.focus()
        }
        ok.addEventListener('click', function () { decide(true) })
        not.addEventListener('click', function () { decide(false) })
      } else {
        if (waits) foot.appendChild(el('p', 'dc-rec', person ? 'A person does this by hand. It is recorded with the name and the time.' : 'The run rests here and goes on when the answer comes.'))
        foot.appendChild(again('Replay'))
      }
      slot.textContent = ''
      slot.appendChild(card)
      demo.setAttribute('data-state', waits ? 'waiting' : 'done')
      if (window.innerWidth < 700) card.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
    }
    function start() {
      go.disabled = true
      go.classList.add('busy')
      now.classList.remove('now-idle')
      demo.setAttribute('data-state', 'running')
      step(0, null)
    }
    go.addEventListener('click', start)
    if (playNow) start()
  }

  // The system is chosen in a small menu in the head of the card: system first, then its hard cases, then Run.
  var sysBtn = document.getElementById('sys-btn'), sysMenu = document.getElementById('sys-menu'), jobsBox = document.getElementById('jobs')
  function menu(open, focusBack) {
    sysBtn.setAttribute('aria-expanded', open ? 'true' : 'false')
    sysMenu.classList.toggle('is-open', open)
    if (open) els.jobs[current].focus()
    else if (focusBack) sysBtn.focus()
  }
  sysBtn.disabled = false
  sysBtn.addEventListener('click', function () { menu(sysBtn.getAttribute('aria-expanded') !== 'true', false) })
  sysMenu.addEventListener('keydown', function (e) {
    if (sysBtn.getAttribute('aria-expanded') !== 'true') return
    var at = els.jobs.indexOf(document.activeElement)
    if (e.key === 'Escape') { e.preventDefault(); menu(false, true) }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      els.jobs[(at + (e.key === 'ArrowDown' ? 1 : els.jobs.length - 1) + (at < 0 ? 0 : 0)) % els.jobs.length].focus()
    }
  })
  sysMenu.addEventListener('focusout', function (e) {
    if (e.relatedTarget && !sysMenu.contains(e.relatedTarget)) menu(false, false)
  })
  document.addEventListener('click', function (e) { if (!sysMenu.contains(e.target)) menu(false, false) })
  els.jobs.forEach(function (b, i) {
    b.addEventListener('click', function () {
      if (i !== current) show(i)
      menu(false, true)
    })
  })
  // The whole diagram of the system opens with "See all steps" on a wide screen.
  els.out.addEventListener('toggle', function (e) {
    if (!e.target.classList || !e.target.classList.contains('names')) return
    demo.classList.toggle('map-open', e.target.open)
    if (e.target.open) {
      draw(SYS[current])
      if (window.innerWidth >= 1000) els.map.parentNode.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' })
    }
  }, true)
  var winLink = document.getElementById('win-link'), winHint = document.getElementById('win-hint')
  if (winLink && winHint) winLink.addEventListener('click', function () { winHint.hidden = false })
  var wait = 0
  window.addEventListener('resize', function () {
    window.clearTimeout(wait)
    wait = window.setTimeout(function () { draw(SYS[current]) }, 120)
  })
  show(0)
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { draw(SYS[current]) })
})()

// Day two: one situation at a time. The visitor says what they think happens, then sees what the engine does.
;(function () {
  'use strict'
  var box = document.getElementById('d2')
  if (!box) return
  var tabs = Array.prototype.slice.call(box.querySelectorAll('.d2-tab'))
  var panels = Array.prototype.slice.call(box.querySelectorAll('.d2-p'))
  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () {
      tabs.forEach(function (o) { o.setAttribute('aria-pressed', o === t ? 'true' : 'false') })
      panels.forEach(function (p, k) { p.classList.toggle('on', k === i) })
    })
  })
  panels.forEach(function (p) {
    var right = +p.getAttribute('data-right')
    var opts = Array.prototype.slice.call(p.querySelectorAll('.d2-o'))
    var said = p.querySelector('.d2-said')
    opts.forEach(function (o, i) {
      o.setAttribute('aria-pressed', 'false')
      o.addEventListener('click', function () {
        opts.forEach(function (x, k) {
          x.setAttribute('aria-pressed', x === o ? 'true' : 'false')
          x.classList.toggle('right', k === right)
        })
        said.textContent = 'See the answer below.'
        p.classList.add('answered')
      })
    })
  })
})()

// The loop: six steps as tiles, and one panel that shows the step that is chosen.
// Describe and Build happen once. After Improve the next run starts at Run again.
;(function () {
  'use strict'
  var box = document.getElementById('lp')
  if (!box) return
  function all(sel) { return Array.prototype.slice.call(box.querySelectorAll(sel)) }
  var tabs = all('.lp-s'), panels = all('.lp-p')
  var pause = document.getElementById('lp-pause'), ask = document.getElementById('lp-ask'), typed = document.getElementById('lp-typed')
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  var playing = !reduced, inView = false, at = 0, timer = 0, typing = 0, decided = false
  var TEXT = typed.textContent

  function type() {
    window.clearInterval(typing)
    if (reduced) { typed.textContent = TEXT; return }
    var n = 0
    typed.textContent = ''
    typing = window.setInterval(function () {
      n += 1
      typed.textContent = TEXT.slice(0, n)
      if (n >= TEXT.length) window.clearInterval(typing)
    }, 26)
  }
  function show(i) {
    at = i
    tabs.forEach(function (t, k) { t.setAttribute('aria-pressed', k === i ? 'true' : 'false') })
    panels.forEach(function (p, k) { p.classList.toggle('on', k === i) })
    if (i === 0) type(); else { window.clearInterval(typing); typed.textContent = TEXT }
    if (i === 3 && !decided) ask.setAttribute('data-ask', 'wait')
  }
  function tick() {
    window.clearTimeout(timer)
    if (!playing || !inView) return
    timer = window.setTimeout(function () { show(at === 5 ? 2 : at + 1); tick() }, at === 0 ? 3600 : 3000)
  }
  function setPlaying(on) {
    playing = on
    pause.setAttribute('aria-pressed', on ? 'false' : 'true')
    pause.textContent = on ? 'Pause' : 'Play'
    tick()
  }
  tabs.forEach(function (t, i) { t.addEventListener('click', function () { show(i); setPlaying(false) }) })
  function decide(how) {
    decided = true
    ask.setAttribute('data-ask', how)
    document.getElementById('lp-yes').setAttribute('aria-pressed', how === 'ok' ? 'true' : 'false')
    document.getElementById('lp-no').setAttribute('aria-pressed', how === 'no' ? 'true' : 'false')
    setPlaying(false)
  }
  document.getElementById('lp-yes').addEventListener('click', function () { decide('ok') })
  document.getElementById('lp-no').addEventListener('click', function () { decide('no') })
  pause.addEventListener('click', function () { setPlaying(!playing) })
  if (reduced) pause.hidden = true
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (list) { inView = list[0].isIntersecting; tick() }, { threshold: 0.4 }).observe(box)
  } else { inView = true; tick() }
})()

// Research: one question, four ways to search the seven help articles of the support example.
// The orders for the two ways by words were made by the search code of the repository. The ways that need
// a model were not run for this page, so they show what was measured and no order.
;(function () {
  'use strict'
  var out = document.getElementById('rs-out')
  if (!out) return
  var NS = 'http://www.w3.org/2000/svg'
  function el(tag, cls, text) { var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n }
  function icon(name) {
    var s = document.createElementNS(NS, 'svg'), u = document.createElementNS(NS, 'use')
    s.setAttribute('class', 'ic'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('aria-hidden', 'true')
    u.setAttribute('href', '#i-' + name); s.appendChild(u)
    return s
  }
  function group(id, sel) { return Array.prototype.slice.call(document.getElementById(id).querySelectorAll(sel)) }
  var P = {
    rp4: ['Returns policy on return shipping', 'We pay for returns if the item is damaged, wrong or faulty. Otherwise, you pay.', 'returns-policy#4'],
    rp3: ['Returns policy on damaged goods', 'Send a photo of the damage and packaging within 7 days.', 'returns-policy#3'],
    k401: ['Where is my order', '', 'KB-401'],
    k201: ['Reset your password', '', 'KB-201'],
    k102: ['How to get a refund', '', 'KB-102'],
    k501: ['Warranty terms', 'Hardware has a 2 year warranty.', 'KB-501'],
    k301: ['Export fails with a timeout', 'Large exports time out.', 'KB-301'],
  }
  var damaged = { hits: [['rp4', 85, 1], ['rp3', 57, 1], ['k401', 19, 0]], note: 'The AI gets the first two passages and their sources. Three more articles match less than a fifth of the question each, so the app skips them.' }
  var locked = { hits: [['k301', 20, 1], ['rp3', 20, 1]], note: 'Both results share only “out” with the question. Neither answers it. “Reset your password” has no matching words.' }
  var DATA = [
    [damaged, damaged],
    [{ hits: [], note: 'No article contains “waranty” or “hardwre”. The app reports no match. A person can take over.' }, { hits: [['k501', 75, 1]], note: 'Groups of three letters help match an unknown word to the closest one.' }],
    [locked, locked],
  ]
  var WAY = ['Word search (BM25).', 'Word search with spelling help.']
  var qs = group('rs-qs', '.rs-q'), ways = group('rs-ways', '.seg-b'), q = 0, w = 0

  function render() {
    out.textContent = ''
    if (w > 1) {
      out.appendChild(el('p', 'rs-none', w === 2
        ? 'Search by meaning needs a model that didn’t run on this page. In tests it found the right document for 7 of 8 questions.'
        : 'Combined search uses each result’s rank. The model didn’t run here. Tests found the right document for 7 of 8 questions.'))
      return
    }
    var d = DATA[q][w]
    if (d.hits.length) {
      var list = el('ol', 'rs-list')
      d.hits.forEach(function (h) {
        var p = P[h[0]], li = el('li', 'rs-hit ' + (h[2] ? 'used' : 'out')), body = el('div')
        li.appendChild(icon(h[2] ? 'ok' : 'no'))
        body.appendChild(el('p', 'rs-t', p[0]))
        if (h[2] && p[1]) body.appendChild(el('p', 'rs-x', p[1]))
        body.appendChild(el('p', 'rs-src', p[2] + (h[2] ? '' : ', left out')))
        li.appendChild(body)
        var m = el('span', 'rs-m'), bar = el('i')
        bar.style.width = Math.round(h[1] * 0.56) + 'px'
        m.appendChild(bar); m.appendChild(el('b', '', h[1] + '%'))
        li.appendChild(m)
        list.appendChild(li)
      })
      out.appendChild(list)
    }
    out.appendChild(el('p', 'rs-say', WAY[w] + ' ' + d.note + ' Each bar shows how much of the question matches.'))
  }
  function pick(list, chosen) { list.forEach(function (b) { b.setAttribute('aria-pressed', b === chosen ? 'true' : 'false') }) }
  qs.forEach(function (b, i) { b.addEventListener('click', function () { q = i; pick(qs, b); render() }) })
  ways.forEach(function (b, i) { b.addEventListener('click', function () { w = i; pick(ways, b); render() }) })
  render()

  var cuts = group('rs-cut', '.seg-b'), doc = document.getElementById('rs-cutdoc'), say = document.getElementById('rs-cut-say')
  var whole = 'Each of the seven articles is under 1,200 characters, so they stay whole as 7 passages.'
  var SAY = ['The seven articles make 11 passages. The returns policy splits into five parts, each with its headings.', whole, whole, whole, 'One per document gives 7 passages.']
  cuts.forEach(function (b, i) {
    b.addEventListener('click', function () { pick(cuts, b); doc.setAttribute('data-cut', String(i)); say.textContent = SAY[i] })
  })
})()

// Control: three layers of limits, seen at an angle. Requests run through them as straight lines.
// A risky one stops at the third layer, turns yellow and waits for a person.
;(function () {
  'use strict'
  var box = document.getElementById('gate')
  var canvas = document.getElementById('gate-canvas')
  if (!box || !canvas || !canvas.getContext) return
  var ctx = canvas.getContext('2d')
  var pauseBtn = document.getElementById('gate-pause')
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  var FONT = '"Schibsted Grotesk", "Segoe UI", sans-serif'
  var NAMES = ['Connections', 'Budget', 'Risky actions']
  // Where each request crosses a layer: u goes into the depth, v from top to bottom.
  var LANES = [[.5, .08], [.16, .2], [.78, .26], [.38, .4], [.9, .52], [.12, .58], [.6, .68], [.3, .84], [.82, .9]]
  var SPEED = 200, TAIL = 260, HOLD = 3.6, HELD_EVERY = 6

  var W = 0, H = 0, h = 0, dx = 0, dy = 0, top = 0, xs = [0, 0, 0]
  var pulses = LANES.map(function (l, i) { return { u: l[0], v: l[1], state: 'idle', delay: 0.25 + i * 0.5, x: 0, wait: 0, alpha: 1, held: false, yellow: false, hit: [0, 0, 0] } })
  var launches = 0, rounds = 0, holding = null
  var playing = !reduced, inView = false, last = 0, raf = 0

  function size() {
    var r = canvas.getBoundingClientRect()
    if (!r.width) return
    var dpr = Math.min(2, window.devicePixelRatio || 1)
    W = r.width; H = r.height
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    h = Math.min(H * 0.56, W * 0.52, 380)
    dx = h * 0.36; dy = h * 0.2
    top = (H - h) / 2 + dy / 2 - 10
    xs = [W * 0.2, W * 0.46, W * 0.72]
    paint()
  }
  function laneY(p) { return top + p.v * h - p.u * dy }
  function crossX(p, k) { return xs[k] + p.u * dx }

  function step(dt) {
    pulses.forEach(function (p) {
      for (var k = 0; k < 3; k++) p.hit[k] = Math.max(0, p.hit[k] - dt * 1.4)
      if (p.state === 'idle') {
        p.delay -= dt
        if (p.delay <= 0) {
          launches++
          p.held = !holding && launches % HELD_EVERY === 0
          if (p.held) { holding = p; rounds++ }
          p.state = 'go'; p.x = -20; p.alpha = 1; p.wait = 0; p.yellow = false
        }
      } else if (p.state === 'go') {
        var before = p.x
        p.x += SPEED * dt
        for (var j = 0; j < 3; j++) {
          var cx = crossX(p, j)
          if (before < cx && p.x >= cx) {
            p.hit[j] = 1
            if (p.held && j === 2 && !p.yellow) { p.x = cx; p.state = 'hold'; p.yellow = true }
          }
        }
        if (p.x - TAIL > W) { p.state = 'idle'; p.delay = 0.5 + (launches * 0.37) % 1.3; if (holding === p) holding = null }
      } else if (p.state === 'hold') {
        p.wait += dt
        if (p.wait >= HOLD) p.state = rounds % 2 ? 'go' : 'fade'
      } else if (p.state === 'fade') {
        p.alpha -= dt * 0.9
        if (p.alpha <= 0) { p.state = 'idle'; p.delay = 0.8; holding = null }
      }
    })
  }

  function planePath(k) {
    var x = xs[k]
    ctx.beginPath()
    ctx.moveTo(x, top); ctx.lineTo(x + dx, top - dy); ctx.lineTo(x + dx, top + h - dy); ctx.lineTo(x, top + h)
    ctx.closePath()
  }

  function paint() {
    if (!W) return
    ctx.clearRect(0, 0, W, H)
    ctx.lineCap = 'round'; ctx.lineJoin = 'round'
    var waiting = holding && (holding.state === 'hold' || holding.state === 'fade') ? holding : null

    // Layers, far side first so the near ones lie over them.
    for (var k = 2; k >= 0; k--) {
      planePath(k)
      ctx.fillStyle = 'rgba(255,255,255,' + (0.035 + k * 0.012) + ')'
      ctx.fill()
    }
    // Every request has its own straight, full line.
    pulses.forEach(function (p) {
      var y = laneY(p), depth = 1 - p.u * 0.4
      var g = ctx.createLinearGradient(0, 0, W, 0)
      g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(0.14, 'rgba(255,255,255,' + 0.26 * depth + ')'); g.addColorStop(1, 'rgba(255,255,255,' + 0.26 * depth + ')')
      ctx.strokeStyle = g; ctx.lineWidth = 1
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke()
    })
    for (k = 0; k < 3; k++) {
      planePath(k)
      var hot = waiting && k === 2
      ctx.strokeStyle = hot ? 'rgba(255,228,92,' + (0.55 + 0.45 * waiting.alpha) + ')' : 'rgba(255,255,255,.62)'
      ctx.lineWidth = hot ? 2 : 1.4
      ctx.stroke()
      ctx.font = (W < 520 ? '13px ' : '15px ') + FONT
      ctx.textBaseline = 'top'
      ctx.fillStyle = hot ? '#ffe45c' : '#b4b4bd'
      ctx.fillText(NAMES[k], xs[k], top + h + 16)
      if (hot) { ctx.font = (W < 520 ? '12.5px ' : '14px ') + FONT; ctx.fillText(W < 520 ? 'waits for you' : 'waits for a person', xs[k], top + h + 38) }
    }
    // The moving part of each request, and the marks where it crossed a layer.
    pulses.forEach(function (p) {
      var y = laneY(p), depth = 1 - p.u * 0.3
      for (var j = 0; j < 3; j++) {
        var cx = crossX(p, j)
        ctx.beginPath(); ctx.arc(cx, y, 2, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(255,255,255,' + (0.3 + p.hit[j] * 0.7) * depth + ')'; ctx.fill()
        if (p.hit[j] > 0 && !(p.yellow && j === 2)) {
          ctx.beginPath(); ctx.arc(cx, y, 2 + (1 - p.hit[j]) * 9, 0, Math.PI * 2)
          ctx.strokeStyle = 'rgba(255,255,255,' + p.hit[j] * 0.5 + ')'; ctx.lineWidth = 1; ctx.stroke()
        }
      }
      if (p.state === 'idle') return
      var rgb = p.yellow ? '255,228,92' : '255,255,255'
      var tail = p.state === 'hold' || p.state === 'fade' ? Math.max(70, TAIL - p.wait * 220) : TAIL
      var g = ctx.createLinearGradient(p.x - tail, 0, p.x, 0)
      g.addColorStop(0, 'rgba(' + rgb + ',0)'); g.addColorStop(1, 'rgba(' + rgb + ',' + p.alpha * (p.yellow ? 1 : depth) + ')')
      ctx.strokeStyle = g; ctx.lineWidth = p.yellow ? 2.4 : 1.8
      ctx.beginPath(); ctx.moveTo(p.x - tail, y); ctx.lineTo(p.x, y); ctx.stroke()
      if (p.state === 'hold' || p.state === 'fade') {
        var breathe = (Math.sin(p.wait * 2.1) + 1) / 2
        ctx.beginPath(); ctx.arc(p.x, y, 11 + breathe * 6, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(255,228,92,' + 0.18 * p.alpha + ')'; ctx.fill()
        ctx.beginPath(); ctx.arc(p.x, y, 5.5, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(255,228,92,' + p.alpha + ')'; ctx.fill()
      } else {
        ctx.beginPath(); ctx.arc(p.x, y, p.yellow ? 3.2 : 2.4, 0, Math.PI * 2)
        ctx.fillStyle = 'rgba(' + rgb + ',' + p.alpha + ')'; ctx.fill()
      }
    })
  }

  function frame(now) {
    raf = 0
    if (!playing || !inView) return
    var dt = Math.min(0.05, (now - (last || now)) / 1000)
    last = now
    step(dt)
    paint()
    raf = window.requestAnimationFrame(frame)
  }
  function kick() {
    if (!raf && playing && inView) { last = 0; raf = window.requestAnimationFrame(frame) }
  }
  function advance(seconds) {
    for (var i = Math.round(seconds * 60); i > 0; i--) step(1 / 60)
    paint()
  }

  pauseBtn.addEventListener('click', function () {
    playing = !playing
    pauseBtn.textContent = playing ? 'Pause' : 'Play'
    pauseBtn.setAttribute('aria-pressed', playing ? 'false' : 'true')
    kick()
  })
  if (reduced) pauseBtn.hidden = true

  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) {
      inView = entries[0].isIntersecting
      kick()
    }, { threshold: 0.2 }).observe(box)
  } else { inView = true }

  // For pictures of the page over time. It keeps playing from there.
  box.advance = advance

  window.addEventListener('resize', size)
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(paint)
  size()
  advance(7) // a still picture to start from: requests on their way, one waiting at the third layer
  kick()
})()

// The setup picker: one choice in each row, and a plain sentence that says what it means.
;(function () {
  'use strict'
  var box = document.getElementById('picker')
  if (!box) return
  var groups = Array.prototype.slice.call(box.querySelectorAll('.pick-group'))
  var line = document.getElementById('pick-line')
  var note = document.getElementById('pick-note')

  function chosen(g) { return g.querySelector('.pick[aria-pressed="true"]') }
  function update() {
    var where = chosen(groups[2]), place = where.getAttribute('data-where')
    // Only what works in this place can be picked. A choice that does not work here moves to the first one that does.
    groups.slice(0, 2).forEach(function (g) {
      Array.prototype.forEach.call(g.querySelectorAll('.pick'), function (b) {
        var on = b.getAttribute('data-on')
        b.disabled = !!on && on.split(' ').indexOf(place) < 0
      })
      if (!chosen(g).disabled) return
      var next = g.querySelector('.pick:not([disabled])')
      if (next) { chosen(g).setAttribute('aria-pressed', 'false'); next.setAttribute('aria-pressed', 'true') }
    })
    var agent = chosen(groups[0]), model = chosen(groups[1])
    line.textContent = (agent.disabled ? 'Describe in chat' : 'Build with ' + agent.getAttribute('data-say')) + '. Use ' + model.getAttribute('data-say') + '. Run ' + where.getAttribute('data-say') + '.'
    var plan = model.hasAttribute('data-plan')
    var text
    if (place === 'server') text = 'Server support is early. Nobody has started this version from its Docker image yet.'
    else if (place === 'browser') text = 'Use an API key. Coding agents and real connections need the Windows app.'
    else if (model.hasAttribute('data-local')) text = 'The AI runs on your PC. Small models can handle short steps.'
    else if (plan) text = 'Each step uses part of your plan’s limit. No API key needed.'
    else text = 'Your key is encrypted on your computer. You pay the provider per request.'
    note.textContent = text
  }
  groups.forEach(function (g) {
    var picks = Array.prototype.slice.call(g.querySelectorAll('.pick'))
    picks.forEach(function (b) {
      b.addEventListener('click', function () {
        picks.forEach(function (o) { o.setAttribute('aria-pressed', o === b ? 'true' : 'false') })
        update()
      })
    })
  })
  update()
})()

// The five screens of the engine. Each works by itself. Without scripts every one shows its finished state.
;(function () {
  'use strict'
  function $(id) { return document.getElementById(id) }
  function all(root, sel) { return Array.prototype.slice.call(root.querySelectorAll(sel)) }
  function press(list, chosen) { list.forEach(function (b) { b.setAttribute('aria-pressed', b === chosen ? 'true' : 'false') }) }

  // On a phone one screen shows at a time.
  var tabs = all(document, '.cap-tab'), caps = all(document, '.scr')
  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () {
      press(tabs, t)
      caps.forEach(function (c, k) { c.classList.toggle('on', k === i) })
    })
  })

  // Prompts: choose a prompt and a model, run it on an earlier run, save it as a version.
  var box = $('try')
  if (box) {
    var p = 1, timer = 0
    var ps = all(box, '[data-p]')
    var reply = $('try-reply'), meta = $('try-meta'), saved = $('try-saved'), save = $('try-save'), run = $('try-run')
    var who = $('try-who'), count = $('try-n'), dots = all($('try-d5'), 'i'), theCase = $('try-case')
    var BASE = 'Hi Mara, you can change the address until we pack your order. Open it and choose Change address.'
    var stale = function () {
      window.clearTimeout(timer)
      box.setAttribute('data-p', String(p))
      box.setAttribute('data-state', 'stale')
      who.textContent = p ? 'Your change' : 'Prompt version 3'
      count.textContent = 'Not run yet'
      dots.forEach(function (d) { d.className = 'wait' })
      meta.textContent = 'Run tests for a score.'
      saved.textContent = ''
      save.disabled = true
    }
    ps.forEach(function (b) { b.addEventListener('click', function () { p = +b.getAttribute('data-p'); press(ps, b); stale() }) })
    run.addEventListener('click', function () {
      window.clearTimeout(timer)
      box.setAttribute('data-state', 'run')
      count.textContent = 'Running'
      timer = window.setTimeout(function () {
        reply.textContent = BASE
        if (p) {
          var add = document.createElement('span')
          add.className = 'chg-text'
          add.textContent = 'See the help article “Change a delivery address”.'
          reply.appendChild(document.createTextNode(' '))
          reply.appendChild(add)
        }
        dots.forEach(function (d, i) { d.className = !p && i === 4 ? 'off' : '' })
        count.textContent = p ? '5 of 5' : '4 of 5'
        meta.textContent = p ? 'Passed. Article named.' : 'Failed again. Same reply, no article named.'
        theCase.textContent = p ? 'The reply must name the help article it used.' : 'The same test failed. The reply must name the help article it used.'
        box.setAttribute('data-state', 'done')
        save.disabled = !p
      }, 650)
    })
    save.addEventListener('click', function () {
      saved.textContent = 'Saved as prompt version 4. The new workflow version is a draft.'
      save.disabled = true
    })
    stale()
  }

  // Tests: a failed cell opens the reason, and a real run becomes a new case.
  var fail = $('tm-fail'), why = $('tm-why'), add = $('tm-add'), tm = $('tm')
  if (fail && why) {
    fail.addEventListener('click', function () {
      var open = fail.getAttribute('aria-expanded') !== 'true'
      fail.setAttribute('aria-expanded', open ? 'true' : 'false')
      why.hidden = !open
    })
  }
  if (add && tm) {
    add.addEventListener('click', function () {
      var tr = document.createElement('tr')
      tr.className = 'new'
      var th = document.createElement('th')
      th.scope = 'row'
      th.textContent = 'Today at 09:12'
      tr.appendChild(th)
      for (var i = 0; i < 3; i++) {
        var td = document.createElement('td'), s = document.createElement('span')
        s.textContent = 'Not scored yet'
        td.appendChild(s)
        tr.appendChild(td)
      }
      tm.tBodies[0].appendChild(tr)
      add.disabled = true
      add.textContent = 'Added as case 6'
    })
  }

  // Versions: a version that scores lower goes live only after a tick, and it can be rolled back.
  var ver = $('ver')
  if (ver) {
    var go = $('ver-go'), yes = $('ver-yes'), no = $('ver-no'), tick = $('ver-tick'), back = $('ver-back'), msg = $('ver-msg')
    var liveV = $('ver-live-v'), liveS = $('ver-live-s'), stageV = $('ver-stage-v'), stageS = $('ver-stage-s')
    var set = function (state) {
      ver.setAttribute('data-state', state)
      var moved = state === 'moved'
      liveV.textContent = moved ? 'Version 5' : 'Version 4'
      liveS.textContent = moved ? '4 of 5 cases pass' : '5 of 5 cases pass'
      stageV.textContent = moved ? 'Nothing here' : 'Version 5'
      stageS.textContent = moved ? 'version 5 is live' : '4 of 5 cases pass'
      go.hidden = moved
      back.hidden = !moved
      tick.checked = false
      yes.disabled = true
    }
    go.addEventListener('click', function () { set('ask'); msg.textContent = ''; tick.focus() })
    tick.addEventListener('change', function () { yes.disabled = !tick.checked })
    no.addEventListener('click', function () { set('idle'); msg.textContent = 'Version 4 stays live.'; go.focus() })
    yes.addEventListener('click', function () { set('moved'); msg.textContent = 'Version 5 is live. You can go back to version 4.'; back.focus() })
    back.addEventListener('click', function () { set('idle'); msg.textContent = 'Version 4 is live again.'; go.focus() })
    set('ask')
  }

  // Runs: open a marked step.
  var tl = $('tl')
  if (tl) {
    var rows = all(tl, 'button.tl-row'), details = all(tl, '.tl-d')
    rows.forEach(function (r) {
      r.addEventListener('click', function () {
        press(rows, r)
        var k = +r.getAttribute('data-d')
        details.forEach(function (d, i) { d.classList.toggle('on', i === k) })
      })
    })
  }
})()

// Planned connections: two rows that slide slowly in opposite directions, only while they are in view.
// Without scripts, and for people who asked for less motion, they are a still grid.
;(function () {
  'use strict'
  var box = document.getElementById('slide'), pauseBtn = document.getElementById('slide-pause')
  if (!box || !pauseBtn) return
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduced) { pauseBtn.hidden = true; return }
  Array.prototype.forEach.call(box.querySelectorAll('.slide-row'), function (row) {
    Array.prototype.slice.call(row.children).forEach(function (li) {
      var copy = li.cloneNode(true)
      copy.setAttribute('aria-hidden', 'true')
      row.appendChild(copy)
    })
  })
  box.classList.add('moving')
  var playing = true, inView = false
  function sync() { box.classList.toggle('is-sliding', playing && inView) }
  pauseBtn.addEventListener('click', function () {
    playing = !playing
    pauseBtn.textContent = playing ? 'Pause' : 'Play'
    pauseBtn.setAttribute('aria-pressed', playing ? 'false' : 'true')
    sync()
  })
  if ('IntersectionObserver' in window) {
    new IntersectionObserver(function (entries) { inView = entries[0].isIntersecting; sync() }, { threshold: 0.1 }).observe(box)
  } else { inView = true }
  sync()
})()

// Ten kinds: on a phone the table opens with three systems; one control shows all seven.
;(function () {
  'use strict'
  var b = document.getElementById('kt-all'), t = document.querySelector('.kt')
  if (!b || !t) return
  b.addEventListener('click', function () {
    var open = b.getAttribute('aria-expanded') !== 'true'
    b.setAttribute('aria-expanded', open ? 'true' : 'false')
    t.classList.toggle('all', open)
    b.textContent = open ? 'Show three systems' : 'Show all seven systems'
  })
})()

// The first screen: three real screens of the app. They show themselves one after the other
// until the visitor touches a tab or the picture. Set SHOTS_AUTOPLAY to false to turn that off.
var SHOTS_AUTOPLAY = true
;(function () {
  'use strict'
  var box = document.getElementById('shots')
  if (!box) return
  var tabs = Array.prototype.slice.call(box.querySelectorAll('.shot-tab'))
  var shots = Array.prototype.slice.call(box.querySelectorAll('.shot'))
  var frame = box.querySelector('.shot-frame'), pauseBtn = document.getElementById('shots-pause')
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  var cur = 0, token = 0, playing = false, userPaused = false, inView = true, rounds = 0
  shots[0].classList.add('is-loaded')
  function prime(k) {
    var im = shots[k].querySelector('img')
    shots[k].classList.add('is-loaded')
    if (!im || !im.decode) return Promise.resolve()
    im.loading = 'eager'
    return Promise.race([im.decode().catch(function () {}), new Promise(function (ok) { setTimeout(ok, 1500) })])
  }
  function show(k) {
    var my = ++token
    cur = k
    tabs.forEach(function (t, i) { t.setAttribute('aria-pressed', i === k ? 'true' : 'false') })
    prime(k).then(function () {
      if (my !== token) return
      void shots[k].offsetWidth
      shots.forEach(function (f, i) { f.classList.toggle('is-on', i === k) })
      if (playing) prime((k + 1) % shots.length)
    })
  }
  function sync() { box.classList.toggle('is-paused', playing && (userPaused || !inView || document.hidden)) }
  function stop() {
    if (!playing) return
    playing = false
    box.classList.remove('is-playing')
    box.classList.remove('is-paused')
    if (pauseBtn) pauseBtn.hidden = true
  }
  tabs.forEach(function (t, i) {
    t.addEventListener('click', function () { stop(); show(i) })
    t.addEventListener('focus', stop)
  })
  if (frame) {
    frame.addEventListener('pointerdown', stop)
    frame.addEventListener('scroll', stop, { passive: true })
  }
  if (!SHOTS_AUTOPLAY || reduced || !pauseBtn || !('IntersectionObserver' in window)) return
  playing = true
  box.classList.add('is-playing')
  pauseBtn.hidden = false
  pauseBtn.addEventListener('click', function () {
    userPaused = !userPaused
    pauseBtn.textContent = userPaused ? 'Play' : 'Pause'
    pauseBtn.setAttribute('aria-pressed', userPaused ? 'true' : 'false')
    sync()
  })
  box.addEventListener('animationend', function (e) {
    if (!playing || e.animationName !== 'ch-line') return
    var next = (cur + 1) % shots.length
    if (next === 0) rounds++
    show(next)
    if (next === 0 && rounds >= 2) stop()
  })
  new IntersectionObserver(function (entries) { inView = entries[0].isIntersecting; sync() }, { threshold: 0.25 }).observe(box)
  document.addEventListener('visibilitychange', sync)
  setTimeout(function () { if (playing) prime(1) }, 2500)
})()

// Things that are coming soon: a thin line travels round the tile once or twice when it comes into view.
;(function () {
  'use strict'
  if (!('IntersectionObserver' in window)) return
  var io = new IntersectionObserver(function (entries) {
    entries.forEach(function (e) { if (e.isIntersecting) { e.target.classList.add('is-seen'); io.unobserve(e.target) } })
  }, { threshold: 0.6 })
  Array.prototype.forEach.call(document.querySelectorAll('.soon'), function (el) { io.observe(el) })
})()

// 59 of 59: the number counts up and the dots fill in one wave, once, when the visitor gets there.
;(function () {
  'use strict'
  var box = document.querySelector('.kinds-proof')
  if (!box || !('IntersectionObserver' in window)) return
  var num = box.querySelector('.n59'), dots = box.querySelectorAll('.dots59 i')
  var reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (reduced || !num || box.getBoundingClientRect().top < window.innerHeight) return
  box.classList.add('is-armed')
  Array.prototype.forEach.call(dots, function (d, k) { d.style.animationDelay = (k * 12) + 'ms' })
  var io = new IntersectionObserver(function (entries) {
    if (!entries[0].isIntersecting) return
    io.disconnect()
    box.classList.remove('is-armed')
    box.classList.add('is-run')
    var t0 = 0
    function step(t) {
      if (!t0) t0 = t
      var p = Math.min(1, (t - t0) / 850)
      num.textContent = String(Math.round(59 * (1 - Math.pow(1 - p, 3))))
      if (p < 1) requestAnimationFrame(step)
    }
    requestAnimationFrame(step)
  }, { threshold: 0.6 })
  io.observe(box)
})()

// The phone menu closes when the visitor scrolls, taps outside it, follows one of its links or presses Escape.
;(function () {
  'use strict'
  var menu = document.querySelector('.menu')
  if (!menu) return
  var from = 0
  function close() { menu.open = false }
  menu.addEventListener('toggle', function () { if (menu.open) from = window.scrollY })
  window.addEventListener('scroll', function () { if (menu.open && Math.abs(window.scrollY - from) > 8) close() }, { passive: true })
  document.addEventListener('pointerdown', function (e) { if (menu.open && !menu.contains(e.target)) close() })
  menu.addEventListener('click', function (e) { if (e.target.closest('a')) close() })
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !menu.open) return
    close()
    menu.querySelector('summary').focus()
  })
})()

// A screenshot opens over the page at a size where its words can be read.
;(function () {
  'use strict'
  var box = document.getElementById('zoom'), big = document.getElementById('zoom-img')
  if (!box || !big || !box.showModal) return
  Array.prototype.slice.call(document.querySelectorAll('.shot-zoom')).forEach(function (a) {
    a.addEventListener('click', function (e) {
      var small = a.querySelector('img')
      e.preventDefault()
      big.src = small.currentSrc || small.src
      big.alt = small.alt
      box.showModal()
      document.documentElement.classList.add('zoom-open')
      big.parentNode.scrollTo(0, 0)
    })
  })
  box.addEventListener('close', function () { document.documentElement.classList.remove('zoom-open') })
})()
