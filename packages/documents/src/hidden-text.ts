/**
 * Text that is in a PDF and that a person who opens it does not see: white on white, fully transparent, too small to
 * read, or outside the page. A reader gets it like any other text, so an order can hold a line that its buyer never saw.
 *
 * It follows the drawing of the page and remembers what is painted where. White on a dark bar can be read, so it is
 * fine, and so is the invisible text that a scanner puts over its picture. Where the ground is not known (a picture, a
 * pattern, an odd shape) nothing is reported: a wrong alarm on every second order would soon be ignored.
 */
type Matrix = [number, number, number, number, number, number]
type Box = [number, number, number, number]
type Rgb = [number, number, number]
/** `null` is a ground or a colour that is not one plain colour. */
interface Ground { box: Box; color: Rgb | null; picture?: boolean }
interface State {
  ctm: Matrix; clip: Box; /** False when what is painted now shows only in part: through an odd shape, a mask or a mix of colours. */ whole: boolean; fill: Rgb | null; alpha: number; mode: number; size: number
  charSpace: number; wordSpace: number; stretch: number; rise: number; leading: number
}

const WHITE: Rgb = [255, 255, 255]
/** The largest difference of red, green or blue, of 255, that the eye takes for the same colour. */
const SAME_COLOR = 16
const TOO_SMALL = 1.5
const INVISIBLE = 3

const times = (m: Matrix, n: Matrix): Matrix => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
]
const at = (m: Matrix, x: number, y: number): [number, number] => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]
const boxOf = (m: Matrix, [x0, y0, x1, y1]: ArrayLike<number> & Iterable<number>): Box => {
  const p = [at(m, x0, y0), at(m, x1, y0), at(m, x0, y1), at(m, x1, y1)]
  return [Math.min(...p.map((q) => q[0])), Math.min(...p.map((q) => q[1])), Math.max(...p.map((q) => q[0])), Math.max(...p.map((q) => q[1]))]
}
const both = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])]
const inside = ([x, y]: [number, number], b: Box) => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3]
const rgb = (hex: unknown): Rgb | null => {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex))
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null
}
const same = (a: Rgb, b: Rgb) => a.every((v, i) => Math.abs(v - b[i]) <= SAME_COLOR)

/** True when a path is one upright rectangle, so that all of its box is painted. A path is [0 x y] move, [1 x y] line, [2 ...] curve, [4] close. */
function isRectangle(path: ArrayLike<number> | null | undefined, box: ArrayLike<number>): boolean {
  if (!path) return false
  let moves = 0
  const corners = new Set<string>()
  for (let i = 0; i < path.length;) {
    const op = path[i]
    if (op === 4) { i += 1; continue }
    if (op !== 0 && op !== 1) return false
    if (op === 0 && ++moves > 1) return false
    const [x, y] = [path[i + 1], path[i + 2]]
    if ((x !== box[0] && x !== box[2]) || (y !== box[1] && y !== box[3])) return false
    corners.add(`${x} ${y}`)
    i += 3
  }
  return corners.size === 4
}

/** What nobody sees on one page, in the order it is drawn. `view` is the visible part of the page. */
export function hiddenText(ops: Record<string, number>, list: { fnArray: number[]; argsArray: any[] }, view: number[]): string[] {
  const page = view as Box
  let s: State = { ctm: [1, 0, 0, 1, 0, 0], clip: page, whole: true, fill: [0, 0, 0], alpha: 1, mode: 0, size: 0, charSpace: 0, wordSpace: 0, stretch: 1, rise: 0, leading: 0 }
  const kept: State[] = []
  const grounds: Ground[] = []
  let line: Matrix = [1, 0, 0, 1, 0, 0]
  let along = 0
  let clipNext = false
  /** One per piece of text. `scanned` waits for the whole page: a scanner may draw its text before the picture. */
  const pieces: { text: string; hidden: boolean; scanned?: [number, number]; start: [number, number]; end: [number, number]; height: number }[] = []

  const paint = (box: Box, color: Rgb | null, picture = false) => grounds.push({ box: both(box, s.clip), color, picture })
  const move = (x: number, y: number) => { line = times(line, [1, 0, 0, 1, x, y]); along = 0 }
  const FILLS = new Set([ops.fill, ops.eoFill, ops.fillStroke, ops.eoFillStroke, ops.closeFillStroke, ops.closeEOFillStroke])
  const PICTURES = new Set([ops.paintImageXObject, ops.paintInlineImageXObject, ops.paintImageMaskXObject, ops.paintSolidColorImageMask])
  const MANY_PICTURES = new Set([ops.paintInlineImageXObjectGroup, ops.paintImageXObjectRepeat, ops.paintImageMaskXObjectRepeat, ops.paintImageMaskXObjectGroup, ops.shadingFill, ops.rawFillPath])

  const show = (glyphs: any[]) => {
    let text = ''
    const from = along
    for (const g of glyphs) {
      if (typeof g === 'number') { along -= (g * s.size * s.stretch) / 1000; continue }
      if (!g) continue
      text += g.unicode ?? ''
      along += ((g.width * s.size) / 1000 + s.charSpace + (g.isSpace ? s.wordSpace : 0)) * s.stretch
    }
    const m = times(s.ctm, line)
    const height = Math.abs(s.size) * Math.hypot(m[2], m[3])
    const middle = at(m, (from + along) / 2, s.rise + s.size * 0.3)
    const [start, end] = [at(m, from, s.rise + s.size * 0.3), at(m, along, s.rise + s.size * 0.3)]
    const add = (hidden: boolean, scanned?: [number, number]) => void pieces.push({ text, hidden, scanned, start, end, height })
    // letters that are drawings (Type 3) bring their own size and colours
    if (!text.trim() || glyphs.some((g) => g?.operatorListId)) return add(false)
    if (height < TOO_SMALL || s.alpha < 0.05 || ![start, middle, end].some((p) => inside(p, page))) return add(true)
    if (s.mode === INVISIBLE) return add(true, middle)
    // an outline has a colour of its own, and text that is a clip shows what is painted through it
    if (s.mode !== 0 || !s.fill) return add(false)
    const ground = grounds.filter((g) => inside(middle, g.box)).at(-1)
    const color = ground ? ground.color : WHITE
    add(!!color && same(s.fill, color))
  }

  list.fnArray.forEach((fn, i) => {
    const a = list.argsArray[i]
    if (fn === ops.save) kept.push({ ...s })
    else if (fn === ops.restore || fn === ops.paintFormXObjectEnd) s = kept.pop() ?? s
    else if (fn === ops.transform) s.ctm = times(s.ctm, a as Matrix)
    else if (fn === ops.paintFormXObjectBegin) {
      kept.push({ ...s })
      if (a?.[0]) s.ctm = times(s.ctm, a[0])
      if (a?.[1]) s.clip = both(s.clip, boxOf(s.ctm, a[1]))
    } else if (fn === ops.setFillRGBColor) s.fill = rgb(a[0])
    else if (fn === ops.setFillColorN || fn === ops.setFillColor) s.fill = null
    else if (fn === ops.setGState) {
      for (const [key, value] of a[0] as [string, any][]) {
        if (key === 'ca') s.alpha = value
        else if (key === 'Font') s.size = value[1]
        else if ((key === 'SMask' && value) || (key === 'BM' && value !== 'source-over')) s.whole = false
      }
    } else if (fn === ops.clip || fn === ops.eoClip) clipNext = true
    else if (fn === ops.constructPath) {
      const [painted, data, box] = a
      if (box) {
        if (FILLS.has(painted) && s.alpha >= 0.05) paint(boxOf(s.ctm, box), s.whole && s.alpha > 0.95 && isRectangle(data?.[0], box) ? s.fill : null)
        if (clipNext) { s.clip = both(s.clip, boxOf(s.ctm, box)); s.whole &&= isRectangle(data?.[0], box) }
      }
      clipNext = false
    } else if (PICTURES.has(fn)) paint(boxOf(s.ctm, [0, 0, 1, 1]), null, true)
    else if (MANY_PICTURES.has(fn)) paint(s.clip, null, true)
    else if (fn === ops.beginText) { line = [1, 0, 0, 1, 0, 0]; along = 0 }
    else if (fn === ops.setTextMatrix) { line = [...(a[0] ?? a)] as Matrix; along = 0 }
    else if (fn === ops.moveText) move(a[0], a[1])
    else if (fn === ops.setLeadingMoveText) { s.leading = a[1]; move(a[0], a[1]) }
    else if (fn === ops.setLeading) s.leading = -a[0]
    else if (fn === ops.nextLine) move(0, s.leading)
    else if (fn === ops.setFont) s.size = a[1]
    else if (fn === ops.setCharSpacing) s.charSpace = a[0]
    else if (fn === ops.setWordSpacing) s.wordSpace = a[0]
    else if (fn === ops.setHScale) s.stretch = a[0] / 100
    else if (fn === ops.setTextRise) s.rise = a[0]
    else if (fn === ops.setTextRenderingMode) s.mode = a[0]
    else if (fn === ops.showText) show(a[0])
  })

  const found: string[] = []
  let last: (typeof pieces)[number] | undefined
  for (const p of pieces) {
    if (!p.text.trim()) { if (last) found[found.length - 1] += p.text; continue } // spaces belong to the text around them
    if (!p.hidden || (p.scanned && grounds.some((g) => g.picture && inside(p.scanned!, g.box)))) { last = undefined; continue }
    // some programs place every word, or every letter, on its own
    const gap = last && Math.hypot(p.start[0] - last.end[0], p.start[1] - last.end[1])
    if (gap === undefined) found.push(p.text)
    else found[found.length - 1] += (gap > p.height * 0.2 ? ' ' : '') + p.text
    last = p
  }
  return found.map((t) => t.replace(/\s+/g, ' ').trim())
}
