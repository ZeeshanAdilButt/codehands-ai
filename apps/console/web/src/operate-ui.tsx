/**
 * Small building blocks shared by the Operate screens (runs, review, tests, deployments, schedules, alerts, cost, judges,
 * prompt proposals, models, memory, blueprints). They use only the design tokens. When the shared primitives of the design
 * system land (Button, Chip, DataTable, EmptyState, Skeleton, ConfirmDialog, Tabs, Toast), these are the ones to swap.
 */
import { inWords } from './readable-value'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { GET, getTenant, useGet, useHash } from './api'
import { Button, Chip, Dialog, EmptyState as SharedEmpty, InlineError, SegmentedControl, SkeletonLines, toast, type IconName } from './ui'
import { useWorkflowNames } from './workflow-names'
import './operate.css'

// ---- formatting -------------------------------------------------------------------------------------------

/** Money: four decimals under a dollar so tiny model costs stay visible, two above. A missing value is a dash. */
export const usd = (n: number | null | undefined) => (n === null || n === undefined || Number.isNaN(n) ? '-' : n === 0 ? '$0' : n < 1 ? `$${n.toFixed(4)}` : `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`)
export const num = (n: number | null | undefined) => (n === null || n === undefined ? '-' : n.toLocaleString())
export const pct = (n: number | null | undefined, digits = 0) => (n === null || n === undefined ? '-' : `${(n * 100).toFixed(digits)}%`)

/** A length of time in the largest sensible unit: 420 ms, 3.2 s, 4 min 10 s, 2 h 5 min, 3 d 4 h. */
export function dur(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || Number.isNaN(ms)) return '-'
  if (ms < 1000) return `${Math.round(ms)} ms`
  const s = ms / 1000
  if (s < 10) return `${s.toFixed(1)} s`
  if (s < 60) return `${Math.round(s)} s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m} min${Math.round(s % 60) ? ` ${Math.round(s % 60)} s` : ''}`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`
  return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`
}

/** "3 min ago", "yesterday", "12 Nov". The exact time belongs in a title. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const ms = now - new Date(iso).getTime()
  if (ms < 0) return 'in the future'
  if (ms < 45_000) return 'just now'
  if (ms < 3_600_000) return `${Math.max(1, Math.round(ms / 60_000))} min ago`
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} h ago`
  if (ms < 172_800_000) return 'yesterday'
  if (ms < 14 * 86_400_000) return `${Math.round(ms / 86_400_000)} days ago`
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: ms > 300 * 86_400_000 ? 'numeric' : undefined })
}
export const exact = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '')
/** Why runs failed, in the words of the newest one. The `cause` is only the key the server groups by, with the numbers taken out. */
export const causeWords = (c: { cause: string; example?: string }) => { const t = c.example ?? c.cause; return t.charAt(0).toUpperCase() + t.slice(1) }
export const short = (id: string) => id.slice(-8)
/**
 * "Version 3" for a deployment id. The server gives every version of a workflow, newest first, and none is ever deleted, so a
 * version is known by its place in that row and keeps its number. The id belongs in a title.
 */
export const verOf = (bundles: { id: string }[], id: string) => { const i = bundles.findIndex((b) => b.id === id); return i < 0 ? `Version ${short(id)}` : `Version ${bundles.length - i}` }
export const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`
/** What a memory was, or can be, learned from, in words: "2 corrections and 1 run marked wrong". */
export const learnedFrom = (corrections: number, fails: number) =>
  [corrections ? plural(corrections, 'correction') : '', fails ? plural(fails, 'run marked wrong', 'runs marked wrong') : ''].filter(Boolean).join(' and ')

// ---- state kept in the address ------------------------------------------------------------------------------

/** The query part of the current hash address, as the single source of truth for filters. Changing it keeps the page mounted. */
export function useQuery() {
  const hash = useHash()
  const q = useMemo(() => new URLSearchParams(hash.split('?')[1] ?? ''), [hash])
  const set = useCallback((patch: Record<string, string | undefined>, replace = true) => {
    const cur = new URLSearchParams((location.hash.slice(1) || '/').split('?')[1] ?? '')
    for (const [k, v] of Object.entries(patch)) (v === undefined || v === '' ? cur.delete(k) : cur.set(k, v))
    const path = (location.hash.slice(1) || '/').split('?')[0]
    const next = `#${path}${cur.toString() ? `?${cur}` : ''}`
    if (replace) {
      history.replaceState(null, '', next)
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    } else location.hash = next.slice(1)
  }, [])
  return { q, get: (k: string) => q.get(k) ?? '', set }
}

/** True while the window is narrower than `px`. Lists use it to become stacked cards. */
export function useNarrow(px = 720) {
  const [narrow, setNarrow] = useState(() => typeof matchMedia !== 'undefined' && matchMedia(`(max-width: ${px}px)`).matches)
  useEffect(() => {
    const m = matchMedia(`(max-width: ${px}px)`)
    const f = () => setNarrow(m.matches)
    m.addEventListener('change', f)
    f()
    return () => m.removeEventListener('change', f)
  }, [px])
  return narrow
}

/** A value kept in this browser (a remembered choice, saved views). Storage can be blocked, so it falls back to memory. */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key)
      return raw ? (JSON.parse(raw) as T) : initial
    } catch {
      return initial
    }
  })
  const save = useCallback((x: T) => {
    setV(x)
    try { localStorage.setItem(key, JSON.stringify(x)) } catch { /* blocked: the choice lasts for this visit */ }
  }, [key])
  return [v, save]
}

/** Keyboard shortcuts for a screen. Ignored while typing in a field or when a dialog is open. */
export function useShortcuts(map: Record<string, (e: KeyboardEvent) => void>, enabled = true) {
  const ref = useRef(map)
  ref.current = map
  useEffect(() => {
    if (!enabled) return
    let gAt = 0
    const on = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return
      // "g then a letter" goes to another screen (the shell's shortcut); that second letter is not ours
      if (e.key === 'g') gAt = Date.now()
      else if (Date.now() - gAt < 1500) return
      const t = e.target as HTMLElement | null
      if (t && (/^(input|textarea|select)$/i.test(t.tagName) || t.isContentEditable)) return
      if (document.querySelector('.modal')) return
      const h = ref.current[e.key.toLowerCase()]
      if (h) h(e)
    }
    document.addEventListener('keydown', on)
    return () => document.removeEventListener('keydown', on)
  }, [enabled])
}

// ---- states -------------------------------------------------------------------------------------------------

export function Skeleton({ rows = 5, label = 'Loading' }: { rows?: number; label?: string }) {
  return (
    <div className="op-skel" role="status" aria-label={label} aria-busy="true">
      <SkeletonLines n={rows} />
      <span className="sr">{label}</span>
    </div>
  )
}

export function EmptyState({ title, children, action, icon }: { title: string; children?: ReactNode; action?: ReactNode; icon?: IconName }) {
  return <SharedEmpty icon={icon ?? 'inbox'} title={title} action={action}>{children}</SharedEmpty>
}

export function ErrorState({ what, error, retry }: { what?: string; error: string; retry?: () => void }) {
  return <InlineError title={what ? `Could not load ${what}` : 'Could not load this'} message={error} onRetry={retry} />
}

/** The three states every list has before it shows data: loading skeleton, error with Try again, then (for the caller) content. */
export function Async({ state, what, rows = 5, children }: { state: { data: unknown; error?: string; reload: () => void }; what: string; rows?: number; children: () => ReactNode }) {
  if (state.data === undefined) return state.error ? <ErrorState what={what} error={state.error} retry={state.reload} /> : <Skeleton rows={rows} label={`Loading ${what}`} />
  return <>{children()}</>
}

// ---- status and small marks ----------------------------------------------------------------------------------

const STATUS: Record<string, { tone?: 'g' | 'w' | 'b' | 'a'; label: string; icon: IconName }> = {
  finished: { tone: 'g', label: 'Finished', icon: 'checkCircle' },
  ok: { tone: 'g', label: 'Done', icon: 'checkCircle' },
  failed: { tone: 'b', label: 'Failed', icon: 'xCircle' },
  waiting: { tone: 'a', label: 'Needs you', icon: 'clock' },
  running: { label: 'Running', icon: 'play' },
  queued: { label: 'Queued', icon: 'list' },
  cancelled: { label: 'Cancelled', icon: 'minus' },
  skipped: { label: 'Skipped', icon: 'minus' },
}
export const statusLabel = (s: string) => STATUS[s]?.label ?? s

/** A status in a word. What went as planned is quiet; trouble and what waits for you stand out. */
export function StatusPill({ status, label, highlightSuccess }: { status: string; label?: string; highlightSuccess?: boolean }) {
  const s = STATUS[status] ?? { label: status, icon: 'minus' as IconName }
  if (!s.tone || (s.tone === 'g' && !highlightSuccess)) return <span className="op-quiet">{label ?? s.label}</span>
  return <Chip tone={s.tone} icon={s.icon}>{label ?? s.label}</Chip>
}

/** Of ids that are step names, the label a person gave the step: read once per workflow and kept for the visit. */
const stepNames = new Map<string, Record<string, string>>()
export function useStepNames(workflows: (string | null | undefined)[]) {
  const names = [...new Set(workflows.filter((w): w is string => !!w))].slice(0, 12)
  const [, loaded] = useState(0)
  const tenant = getTenant()
  useEffect(() => {
    let alive = true
    for (const w of names) {
      const key = `${tenant}:${w}`
      if (stepNames.has(key)) continue
      stepNames.set(key, {})
      GET<any>(`/v1/workflows/${encodeURIComponent(w)}`)
        .then((x) => {
          stepNames.set(key, Object.fromEntries(Object.entries(x.ir?.nodes ?? {}).flatMap(([id, n]: [string, any]) => (n.label ? [[id, n.label as string]] : []))))
          if (alive) loaded((n) => n + 1)
        })
        // a workflow that is gone has no names to give: the id stays on screen, and the next visit asks again
        .catch(() => void stepNames.delete(key))
    }
    return () => { alive = false }
  }, [names.join('|'), tenant])
  return useCallback((workflow: string | null | undefined, step: string | null | undefined) => (step ? stepNames.get(`${tenant}:${workflow}`)?.[step] ?? step : ''), [tenant])
}

const TICK: Record<string, string> = { finished: 'finished', failed: 'failed', waiting: 'waiting', running: 'running', queued: 'running' }
type LineRun = { id: string; status: string; createdAt: string; workflow?: string }
const tickOf = (r: LineRun) => TICK[r.status] ?? 'other'
const lineWords = (shown: LineRun[]) => {
  const n = (s: string) => shown.filter((r) => tickOf(r) === s).length
  return [n('failed') && `${n('failed')} failed`, n('waiting') && plural(n('waiting'), 'needs you', 'need you'), n('running') && `${n('running')} running`, n('finished') && `${n('finished')} finished`].filter(Boolean).join(', ') || 'none'
}

/**
 * The run line: one tick per run, oldest at the left. Finished is short and quiet, failed is tall and red, waiting for a person is
 * blue, running is open. It means the same wherever it is shown. `runs` come newest first, as the server gives them.
 */
export function RunLine({ runs, max = 40 }: { runs: LineRun[]; max?: number }) {
  const shown = runs.slice(0, max).reverse()
  return (
    <span className="runline" role="img" aria-label={`Last ${plural(shown.length, 'run')}: ${lineWords(shown)}`}>
      {shown.map((r) => <i key={r.id} data-s={tickOf(r)} title={`${statusLabel(r.status)}, ${ago(r.createdAt)}`} />)}
    </span>
  )
}

/**
 * The large run line at the top of a screen. Every tick opens its run, and the line under it says which run is pointed at. It is
 * one stop for the Tab key: the arrows, Home and End move along it.
 */
export function RunStrip<R extends LineRun>({ runs, max = 50, say }: { runs: R[]; max?: number; say: (r: R) => string }) {
  const shown = runs.slice(0, max).reverse()
  const [at, setAt] = useState<string>()
  const box = useRef<HTMLDivElement>(null)
  const cur = shown.find((r) => r.id === at)
  const stop = cur?.id ?? shown[shown.length - 1]?.id
  const move = (e: React.KeyboardEvent) => {
    const i = shown.findIndex((r) => r.id === stop)
    const to = e.key === 'ArrowLeft' ? i - 1 : e.key === 'ArrowRight' ? i + 1 : e.key === 'Home' ? 0 : e.key === 'End' ? shown.length - 1 : -1
    if (to < 0 || to >= shown.length) return
    e.preventDefault()
    ;(box.current?.children[to] as HTMLElement | undefined)?.focus()
  }
  return (
    <div className="runstrip" onMouseLeave={() => setAt(undefined)}>
      <div ref={box} className="runline big" role="group" aria-label={`Last ${plural(shown.length, 'run')}: ${lineWords(shown)}`} onKeyDown={move}>
        {shown.map((r) => <a key={r.id} data-s={tickOf(r)} href={`#/runs/${r.id}`} aria-label={say(r)} tabIndex={r.id === stop ? 0 : -1} onFocus={() => setAt(r.id)} onBlur={() => setAt(undefined)} onMouseEnter={() => setAt(r.id)} />)}
      </div>
      <p aria-hidden="true">{cur ? say(cur) : `The last ${plural(shown.length, 'run')}, newest at the right. Point at one to see it, click to open it.`}</p>
    </div>
  )
}

export function Tag({ tone, children, title }: { tone?: 'g' | 'w' | 'b' | 'a' | 'n'; children: ReactNode; title?: string }) {
  return <span title={title}><Chip tone={tone === 'n' ? undefined : tone} plain>{children}</Chip></span>
}

/** One number with a label, for the strip at the top of a screen. */
export function Stat({ label, value, sub, tone }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'g' | 'w' | 'b' }) {
  return (
    <div className="op-stat" data-tone={tone}>
      <span className="op-stat-label">{label}</span>
      <span className="op-stat-value">{value}</span>
      {sub && <span className="op-stat-sub">{sub}</span>}
    </div>
  )
}

/** A bar that fills to value/max. It says its numbers in words for screen readers. */
export function Meter({ value, max = 1, label, tone, warnAt }: { value: number; max?: number; label: string; tone?: 'g' | 'w' | 'b'; warnAt?: number }) {
  const f = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0
  const t = tone ?? (warnAt !== undefined && f >= warnAt ? (f >= 1 ? 'b' : 'w') : 'g')
  return (
    <span className="op-meter" role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={Math.min(value, max)} data-tone={t}>
      <span style={{ width: `${f * 100}%` }} />
    </span>
  )
}

/** Segmented buttons, optionally with a count. `value` is the pressed one. */
export function Segmented<T extends string>({ options, value, onChange, label }: { options: { value: T; label: string; count?: number; title?: string }[]; value: T; onChange: (v: T) => void; label: string }) {
  return <SegmentedControl label={label} value={value} onChange={onChange} options={options.map((o) => ({ id: o.value, label: o.count !== undefined ? `${o.label} (${o.count.toLocaleString()})` : o.label }))} />
}

/** A table that scrolls sideways inside its card on a narrow screen, and says so. */
export function ScrollTable({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="op-scroll-wrap">
      <div className="op-scroll" tabIndex={0} role="region" aria-label={label}>{children}</div>
      <p className="op-scroll-hint">Scroll sideways to see all columns.</p>
    </div>
  )
}

export function Section({ title, hint, actions, children, flush, id }: { title?: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; flush?: boolean; id?: string }) {
  return (
    <section className={`card op-section${flush ? ' flush' : ''}`} aria-labelledby={title && id ? id : undefined}>
      {(title || actions) && (
        <header className="op-section-head">
          <div className="col" style={{ gap: 2 }}>
            {title && <h2 id={id}>{title}</h2>}
            {hint && <p className="muted small">{hint}</p>}
          </div>
          {actions && <div className="row">{actions}</div>}
        </header>
      )}
      {children}
    </section>
  )
}

/** The words of a screen's purpose, one line, under the title. Plain, no jargon. */
export function Purpose({ children }: { children: ReactNode }) {
  return <p className="op-purpose">{children}</p>
}

// ---- confirm dialog -----------------------------------------------------------------------------------------

/** A confirmation that states the exact effect. Esc cancels, focus stays inside, and it returns focus when it closes. */
export function Confirm({ title, children, confirm, danger, busy, disabled, onConfirm, onCancel }: { title: string; children: ReactNode; confirm: string; danger?: boolean; busy?: boolean; disabled?: boolean; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Dialog title={title} size="sm" onClose={onCancel} busy={busy}
      footer={<><Button onClick={onCancel} disabled={busy} autoFocus={danger}>Cancel</Button><Button variant={danger ? 'danger' : 'primary'} className={danger ? 'solid' : ''} loading={busy} disabled={disabled} onClick={onConfirm} autoFocus={!danger}>{confirm}</Button></>}>
      <div className="col" style={{ gap: 'var(--s2)' }}>{children}</div>
    </Dialog>
  )
}

/** Runs an async call, toasts the result and says when it is busy. */
export function useAct(after?: () => void) {
  const [busy, setBusy] = useState<string>()
  const act = useCallback(async (key: string, fn: () => Promise<unknown>, ok?: string | ((r: any) => string)) => {
    setBusy(key)
    try {
      const r = await fn()
      const msg = typeof ok === 'function' ? ok(r) : ok
      if (msg) toast(msg)
      after?.()
      return true
    } catch (e) {
      toast((e as Error).message, true)
      return false
    } finally {
      setBusy(undefined)
    }
  }, [after])
  return { busy, act }
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  return (
    <button className="sm quiet" onClick={() => { void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500) }, () => toast('Copying is blocked in this browser.', true)) }}>
      {done ? 'Copied' : label}
    </button>
  )
}

// ---- charts -------------------------------------------------------------------------------------------------

export interface BarPoint { label: string; value: number; note?: string }

/**
 * A bar chart in plain SVG with a labelled axis and a text alternative. Every bar has a title; the first, middle and last
 * labels are drawn, and the same numbers are available as a table to screen readers.
 */
const axisDay = (label: string) => (/^\d{4}-\d\d-\d\d$/.test(label) ? new Date(`${label}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' }) : label)
export function BarChart({ data, format = (n) => String(n), title, yLabel, height = 160 }: { data: BarPoint[]; format?: (n: number) => string; title: string; yLabel: string; height?: number }) {
  const phone = useNarrow(600)
  const W = useNarrow(1000) ? (phone ? 360 : 640) : 1120
  const pad = { l: 52, r: 8, t: 8, b: 26 }
  const max = Math.max(...data.map((d) => d.value), 0.0000001)
  const ticks = [0, max / 2, max]
  const bw = Math.min(28, ((W - pad.l - pad.r) / Math.max(1, data.length)) * 0.72)
  const step = (W - pad.l - pad.r) / Math.max(1, data.length)
  const H = height
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max)
  const showLabel = (i: number) => data.length <= 8 || i === 0 || i === data.length - 1 || i === Math.floor(data.length / 2)
  return (
    <figure className="op-chart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${title}. ${yLabel}. Highest ${format(max)}.`} preserveAspectRatio="xMidYMid meet">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={W - pad.r} y1={y(t)} y2={y(t)} className="op-grid" />
            <text x={pad.l - 6} y={y(t) + 4} textAnchor="end" className="op-axis">{format(t)}</text>
          </g>
        ))}
        {data.map((d, i) => {
          const x = pad.l + step * i + (step - bw) / 2
          return (
            <g key={d.label + i}>
              <rect x={x} y={y(d.value)} width={bw} height={Math.max(2, H - pad.b - y(d.value))} rx="3" className="op-bar"><title>{`${d.label}: ${format(d.value)}${d.note ? `, ${d.note}` : ''}`}</title></rect>
              {showLabel(i) && <text x={x + bw / 2} y={H - 8} textAnchor={i === 0 ? 'start' : i === data.length - 1 ? 'end' : 'middle'} className="op-axis">{axisDay(d.label)}</text>}
            </g>
          )
        })}
      </svg>
      {/* in a box of its own: a hidden table keeps its height, and the page would scroll into nothing */}
      <div className="sr"><table><caption>{title}</caption><thead><tr><th>Day</th><th>{yLabel}</th></tr></thead><tbody>{data.map((d) => <tr key={d.label}><td>{d.label}</td><td>{format(d.value)}</td></tr>)}</tbody></table></div>
    </figure>
  )
}

/** A horizontal list of labelled bars, for "by box", "by model", "by customer". */
export function HBars({ rows, format = (n) => String(n), label }: { rows: { key: string; label: ReactNode; value: number; sub?: ReactNode }[]; format?: (n: number) => string; label: string }) {
  const max = Math.max(...rows.map((r) => r.value), 0.0000001)
  return (
    <ul className="op-hbars" aria-label={label}>
      {rows.map((r) => (
        <li key={r.key}>
          <span className="op-hbars-name">{r.label}{r.sub && <span className="small muted"> {r.sub}</span>}</span>
          <span className="op-hbars-bar" aria-hidden="true"><span style={{ width: r.value > 0 ? `${Math.max(1, (r.value / max) * 100)}%` : 0 }} /></span>
          <span className="op-hbars-val">{format(r.value)}</span>
        </li>
      ))}
    </ul>
  )
}

// ---- JSON: reading and comparing -------------------------------------------------------------------------------

export type Leaf = string | number | boolean | null
export function flatten(v: unknown, path = '', out: Record<string, Leaf> = {}): Record<string, Leaf> {
  if (v !== null && typeof v === 'object') {
    const entries = Array.isArray(v) ? v.map((x, i) => [`${path}[${i}]`, x] as const) : Object.entries(v as Record<string, unknown>).map(([k, x]) => [path ? `${path}.${k}` : k, x] as const)
    if (!entries.length) out[path || '(root)'] = Array.isArray(v) ? '[]' : '{}'
    for (const [p, x] of entries) flatten(x, p, out)
  } else out[path || '(root)'] = (v ?? null) as Leaf
  return out
}

export interface Change { path: string; kind: 'added' | 'removed' | 'changed' | 'same'; from?: Leaf; to?: Leaf }
/** What changed from `before` to `after`, field by field. Unchanged fields are included so a reader can show or hide them. */
export function diffJson(before: unknown, after: unknown): Change[] {
  const a = flatten(before)
  const b = flatten(after)
  const out: Change[] = []
  for (const p of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const inA = p in a
    const inB = p in b
    if (inA && !inB) out.push({ path: p, kind: 'removed', from: a[p] })
    else if (!inA && inB) out.push({ path: p, kind: 'added', to: b[p] })
    else out.push(JSON.stringify(a[p]) === JSON.stringify(b[p]) ? { path: p, kind: 'same', from: a[p], to: b[p] } : { path: p, kind: 'changed', from: a[p], to: b[p] })
  }
  return out
}
const show = (v: Leaf | undefined) => (v === undefined ? '' : typeof v === 'string' ? inWords(v) : JSON.stringify(v))

const ORDER: Record<Change['kind'], number> = { changed: 0, added: 1, removed: 2, same: 3 }
/**
 * A field by field comparison. Changes first; unchanged fields are one click away. Nothing is red or struck through: a box that
 * leaves out a field of its input did nothing wrong. `removed` names the fields that are left out ("not passed on") and folds them.
 */
export function ChangeList({ changes, before = 'Before', after = 'After', empty = 'Nothing changed.', removed }: { changes: Change[]; before?: string; after?: string; empty?: string; removed?: string }) {
  const [all, setAll] = useState(false)
  const [left, setLeft] = useState(false)
  const moved = changes.filter((c) => c.kind !== 'same' && (!removed || left || c.kind !== 'removed')).sort((a, b) => ORDER[a.kind] - ORDER[b.kind])
  const rows = all ? changes : moved
  const n = (k: Change['kind']) => changes.filter((c) => c.kind === k).length
  return (
    <div className="col" style={{ gap: 'var(--s2)' }}>
      <div className="row small muted">
        <span>{plural(n('added'), 'field')} added</span><span aria-hidden="true">·</span><span>{n('changed')} changed</span><span aria-hidden="true">·</span><span>{n('removed')} {removed ?? 'removed'}</span><span aria-hidden="true">·</span><span>{n('same')} unchanged</span>
        {n('same') > 0 && moved.length > 0 && <button className="sm quiet" aria-pressed={all} onClick={() => setAll(!all)}>{all ? 'Hide unchanged' : 'Show unchanged'}</button>}
        {removed && n('removed') > 0 && <button className="sm quiet" aria-pressed={left} onClick={() => setLeft(!left)}>{left ? `Hide ${removed}` : `Show ${removed}`}</button>}
      </div>
      {rows.length === 0 ? <p className="muted small">{empty}</p> : (
        <ul className="op-changes" aria-label="Changed fields">
          {rows.map((c) => (
            <li key={c.path} data-kind={c.kind}>
              <span className="op-change-mark" aria-hidden="true">{c.kind === 'added' ? '+' : c.kind === 'removed' ? '-' : c.kind === 'changed' ? '~' : ''}</span>
              <code className="op-change-path">{c.path}</code>
              <span className="op-change-val">
                {c.kind === 'added' && <><span className="sr">added: </span><span className="op-new">{show(c.to)}</span></>}
                {c.kind === 'removed' && <><span className="sr">removed: </span><span className="op-old">{show(c.from)}</span></>}
                {c.kind === 'changed' && <><span className="sr">{before}: </span><span className="op-old">{show(c.from)}</span><span aria-hidden="true"> to </span><span className="sr">{after}: </span><span className="op-new">{show(c.to)}</span></>}
                {c.kind === 'same' && <span className="muted">{show(c.to)}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** JSON in a box with a copy button, for values too long to read in a line. */
export function Code({ value, label, max = 320 }: { value: unknown; label: string; max?: number }) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? 'null'
  return (
    <div className="op-code">
      <div className="op-code-bar"><span className="small muted">{label}</span><CopyButton text={text} /></div>
      <pre tabIndex={0} aria-label={label} style={{ maxHeight: max }}>{text}</pre>
    </div>
  )
}

/** A side by side or stacked line diff of two texts (prompts). Lines only in the new text are added, only in the old removed. */
export function TextDiff({ a, b }: { a: string; b: string }) {
  const x = a.split('\n')
  const y = b.split('\n')
  // longest common subsequence on lines: prompts are short, so the quadratic table is fine
  const t: number[][] = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0))
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1])
  const rows: { k: ' ' | '+' | '-'; s: string }[] = []
  let i = 0
  let j = 0
  while (i < x.length && j < y.length) {
    if (x[i] === y[j]) { rows.push({ k: ' ', s: x[i] }); i++; j++ }
    else if (t[i + 1][j] >= t[i][j + 1]) rows.push({ k: '-', s: x[i++] })
    else rows.push({ k: '+', s: y[j++] })
  }
  while (i < x.length) rows.push({ k: '-', s: x[i++] })
  while (j < y.length) rows.push({ k: '+', s: y[j++] })
  const changed = rows.filter((r) => r.k !== ' ').length
  return (
    <div className="op-textdiff" role="group" aria-label={`Text comparison, ${changed} changed lines`}>
      {rows.map((r, n) => (
        <div key={n} data-k={r.k}><span aria-hidden="true">{r.k === ' ' ? '' : r.k}</span><span className="sr">{r.k === '+' ? 'added: ' : r.k === '-' ? 'removed: ' : ''}</span><span>{r.s || ' '}</span></div>
      ))}
    </div>
  )
}

/** Paging controls: "1 to 50 of 1,203", Previous and Next. */
export function Pager({ offset, limit, total, onPage }: { offset: number; limit: number; total: number; onPage: (offset: number) => void }) {
  if (total <= limit) return total ? <p className="op-pager small muted">{plural(total, 'result')}</p> : null
  const to = Math.min(total, offset + limit)
  return (
    <nav className="op-pager" aria-label="Pages">
      <span className="small muted">{(offset + 1).toLocaleString()} to {to.toLocaleString()} of {total.toLocaleString()}</span>
      <span className="row">
        <button className="sm" disabled={offset <= 0} onClick={() => onPage(Math.max(0, offset - limit))}>Previous</button>
        <button className="sm" disabled={to >= total} onClick={() => onPage(offset + limit)}>Next</button>
      </span>
    </nav>
  )
}

/** A search field with a clear button. Applies after a short pause so each keystroke does not reload the list. */
export function SearchBox({ value, onChange, placeholder, label }: { value: string; onChange: (v: string) => void; placeholder: string; label: string }) {
  const [text, setText] = useState(value)
  useEffect(() => setText(value), [value])
  useEffect(() => {
    if (text === value) return
    const id = setTimeout(() => onChange(text), 300)
    return () => clearTimeout(id)
  }, [text, value, onChange])
  return (
    <div className="op-search">
      <input type="text" role="searchbox" aria-label={label} placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && (setText(''), onChange(''))} />
      {text && <button className="quiet" aria-label="Clear the search" onClick={() => { setText(''); onChange('') }}>Clear</button>}
    </div>
  )
}

// ---- small shared pieces for the settings-like screens ---------------------------------------------------------

/** A workflow picker fed by the workspace's workflows. */
export function WorkflowSelect({ value, onChange, label = 'Workflow', anyLabel }: { value: string; onChange: (v: string) => void; label?: string; anyLabel?: string }) {
  const { nameOf } = useWorkflowNames()
  const w = useGet<any[]>('/v1/workflows')
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{anyLabel ?? 'Pick a workflow'}</option>
      {(w.data ?? []).map((x) => <option key={x.name} value={x.name}>{nameOf(x.name)}</option>)}
    </select>
  )
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
/** A cron line in words for the common shapes; anything else is shown as it is. */
export function cronWords(cron: string): string {
  const f = cron.trim().split(/\s+/)
  if (f.length !== 5) return `Cron ${cron}`
  const [m, h, dom, mon, dow] = f
  const at = /^\d+$/.test(m) && /^\d+$/.test(h) ? `${h.padStart(2, '0')}:${m.padStart(2, '0')}` : ''
  const step = /^\*\/(\d+)$/.exec(m)
  if (step && h === '*' && dom === '*' && mon === '*' && dow === '*') return `Every ${step[1]} minutes`
  if (m === '0' && h === '*' && dom === '*' && mon === '*' && dow === '*') return 'Every hour, on the hour'
  if (at && dom === '*' && mon === '*') {
    if (dow === '*') return `Every day at ${at}`
    if (dow === '1-5') return `Every weekday at ${at}`
    if (/^\d$/.test(dow)) return `Every ${DAYS[Number(dow) % 7]} at ${at}`
  }
  return `Cron ${cron}`
}
export function everyWords(seconds: number): string {
  if (seconds % 86400 === 0) return seconds === 86400 ? 'Every day' : `Every ${seconds / 86400} days`
  if (seconds % 3600 === 0) return seconds === 3600 ? 'Every hour' : `Every ${seconds / 3600} hours`
  if (seconds % 60 === 0) return seconds === 60 ? 'Every minute' : `Every ${seconds / 60} minutes`
  return `Every ${seconds} seconds`
}
/** "in 2 h", "in 5 min", or "3 min ago" for a moment in time. */
export function whenRel(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return ''
  const ms = new Date(iso).getTime() - now
  return ms >= 0 ? (ms < 45_000 ? 'in a moment' : `in ${dur(Math.max(1, Math.round(ms / 60_000)) * 60_000)}`) : ago(iso, now)
}
