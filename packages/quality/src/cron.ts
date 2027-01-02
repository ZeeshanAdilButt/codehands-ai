import { QualityError } from './util.ts'

/**
 * Five-field cron (minute hour day-of-month month day-of-week) in a named time zone. Written here so nothing
 * outside is needed. Supports `*`, lists, ranges, steps and month and weekday names. When both day-of-month and
 * day-of-week are restricted, a day matches if either does (the classic rule).
 * Daylight saving: a wall-clock time that does not exist (spring forward) is skipped for that day; one that
 * happens twice (fall back) fires once, at its first occurrence.
 */
export interface CronSpec {
  minutes: Set<number>
  hours: Set<number>
  dom: Set<number>
  months: Set<number>
  dow: Set<number>
  domAny: boolean
  dowAny: boolean
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function field(src: string, min: number, max: number, names?: string[], nameBase = 0): { set: Set<number>; any: boolean } {
  const set = new Set<number>()
  const num = (s: string): number => {
    const i = names ? names.indexOf(s.toLowerCase()) : -1
    const n = i >= 0 ? i + nameBase : /^\d+$/.test(s) ? Number(s) : NaN
    if (Number.isNaN(n)) throw new QualityError(400, `cron: cannot read "${s}"`)
    return n
  }
  for (const part of src.split(',')) {
    const [rangePart, stepPart, extraStep] = part.split('/')
    if (extraStep !== undefined) throw new QualityError(400, `cron: bad step in "${part}"`)
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step < 1) throw new QualityError(400, `cron: bad step in "${part}"`)
    let lo = min
    let hi = max
    if (rangePart !== '*') {
      const [a, b, extraBound] = rangePart.split('-')
      if (extraBound !== undefined) throw new QualityError(400, `cron: bad range in "${part}"`)
      lo = num(a)
      hi = b === undefined ? (stepPart === undefined ? lo : max) : num(b)
    }
    if (lo < min || hi > max || lo > hi) throw new QualityError(400, `cron: "${part}" is outside ${min}-${max}`)
    for (let v = lo; v <= hi; v += step) set.add(v)
  }
  return { set, any: src === '*' || src === '*/1' }
}

export function parseCron(expr: string): CronSpec {
  const f = expr.trim().split(/\s+/)
  if (f.length !== 5) throw new QualityError(400, 'cron needs five fields: minute hour day-of-month month day-of-week')
  const minutes = field(f[0], 0, 59)
  const hours = field(f[1], 0, 23)
  const dom = field(f[2], 1, 31)
  const months = field(f[3], 1, 12, MONTHS, 1)
  const dow = field(f[4], 0, 7, DAYS, 0)
  if (dow.set.has(7)) {
    dow.set.delete(7)
    dow.set.add(0)
  }
  return { minutes: minutes.set, hours: hours.set, dom: dom.set, months: months.set, dow: dow.set, domAny: dom.any, dowAny: dow.any }
}

export function assertTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    throw new QualityError(400, `unknown time zone "${tz}" (use a name like Europe/Berlin or UTC)`)
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>()
function fmt(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz)
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    fmtCache.set(tz, f)
  }
  return f
}

/**
 * How far a zone's wall clock is ahead of UTC at an instant. Asking the zone data costs, and zones change their clocks
 * on quarter hours, so it is asked once per quarter hour.
 */
const offsets = new Map<string, number>()
function offsetAt(t: number, tz: string): number {
  const at = Math.floor(t / 900_000) * 900_000
  const key = `${tz}|${at}`
  let offset = offsets.get(key)
  if (offset === undefined) {
    const p: Record<string, number> = {}
    for (const x of fmt(tz).formatToParts(new Date(at))) if (x.type !== 'literal') p[x.type] = Number(x.value)
    offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - at
    if (offsets.size >= 20_000) offsets.clear()
    offsets.set(key, offset)
  }
  return offset
}

/** Wall-clock fields of an instant in a zone. */
export function localParts(t: number, tz: string): { y: number; m: number; d: number; h: number; mi: number } {
  const w = new Date(t + offsetAt(t, tz))
  return { y: w.getUTCFullYear(), m: w.getUTCMonth() + 1, d: w.getUTCDate(), h: w.getUTCHours(), mi: w.getUTCMinutes() }
}

/** The instant a wall-clock time happens in a zone, or undefined when it does not exist that day. */
export function zonedToUtc(y: number, m: number, d: number, h: number, mi: number, tz: string): number | undefined {
  const wall = Date.UTC(y, m - 1, d, h, mi)
  let t = wall - offsetAt(wall, tz)
  t = wall - offsetAt(t, tz)
  const back = localParts(t, tz)
  if (back.y !== y || back.m !== m || back.d !== d || back.h !== h || back.mi !== mi) return undefined
  // on a repeated hour the earlier instant is the first occurrence
  const earlier = t - 3600_000
  const e = localParts(earlier, tz)
  if (e.y === y && e.m === m && e.d === d && e.h === h && e.mi === mi) return earlier
  return t
}

function dayMatches(c: CronSpec, y: number, m: number, d: number): boolean {
  if (!c.months.has(m)) return false
  const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay()
  const domOk = c.dom.has(d)
  const dowOk = c.dow.has(dow)
  if (c.domAny && c.dowAny) return true
  if (c.domAny) return dowOk
  if (c.dowAny) return domOk
  return domOk || dowOk
}

/** First fire time strictly after `after`, in the zone. Looks up to five years ahead, then gives up. */
export function nextCron(c: CronSpec | string, after: Date, tz = 'UTC'): Date | undefined {
  const spec = typeof c === 'string' ? parseCron(c) : c
  const start = localParts(after.getTime(), tz)
  const hours = [...spec.hours].sort((a, b) => a - b)
  const minutes = [...spec.minutes].sort((a, b) => a - b)
  let day = Date.UTC(start.y, start.m - 1, start.d)
  for (let i = 0; i < 366 * 5; i++, day += 86400_000) {
    const dt = new Date(day)
    const y = dt.getUTCFullYear()
    const m = dt.getUTCMonth() + 1
    const d = dt.getUTCDate()
    if (!dayMatches(spec, y, m, d)) continue
    // wall times map to instants in the same order (a repeated one to its first), so the first hit is the answer and
    // times up to the start's own need no look: working out each one is what costs
    for (const h of hours) {
      if (i === 0 && h < start.h) continue
      for (const mi of minutes) {
        if (i === 0 && h === start.h && mi <= start.mi) continue
        const t = zonedToUtc(y, m, d, h, mi, tz)
        if (t !== undefined && t > after.getTime()) return new Date(t)
      }
    }
  }
  return undefined
}
