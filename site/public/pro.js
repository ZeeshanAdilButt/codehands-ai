// The Pro part of the start page and of the privacy page. It stays hidden until the address of the live checkout is filled in here.
// Before that, go through "Before it is sold" in docs/desktop.md. Never put a sandbox address here: its test card pays with no money.
;(function () {
  'use strict'
  var CHECKOUT = ''
  if (!/^https:\/\/(buy|api)\.polar\.sh\//.test(CHECKOUT)) return
  document.querySelectorAll('[data-pro]').forEach(function (el) { el.hidden = false })
  document.querySelectorAll('a[data-checkout]').forEach(function (a) { a.href = CHECKOUT })
})()
