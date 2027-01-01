// Small helpers that the scripts of the page share.
export const still = matchMedia('(prefers-reduced-motion: reduce)').matches

export function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.filter((c) => c !== null && c !== undefined))
  return node
}
export function icon(name) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  node.setAttribute('aria-hidden', 'true')
  use.setAttribute('href', `#i-${name}`)
  node.append(use)
  return node
}
// Calls back when the node comes into view: once, or each time it comes and goes.
export function whenSeen(node, run, { always = false, margin = '0px' } = {}) {
  const watch = new IntersectionObserver(([entry]) => {
    if (always) return run(entry.isIntersecting)
    if (entry.isIntersecting) { watch.disconnect(); run() }
  }, { rootMargin: margin })
  watch.observe(node)
}
