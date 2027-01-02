import {
  Children, Component, cloneElement, isValidElement, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type ButtonHTMLAttributes, type AnchorHTMLAttributes, type InputHTMLAttributes, type ReactElement, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes,
  type CSSProperties,
} from 'react'
import { createPortal } from 'react-dom'
import { loadFailures } from './api'
import { takeFocusBack } from './focus'
import { Icon, type IconName } from './icons'

export { Icon, type IconName }

/*
 * The console's shared primitives. Every screen is built from these, so buttons, fields, tables, dialogs and messages look
 * and behave the same everywhere. The rules are in docs/design-system.md and every primitive is shown on the #/design page.
 * Older names (Chip, Empty, PageHead, Notice, Loading, ErrorBox, toast) keep working and now use the same styles.
 */

/* ---------- small helpers ---------- */

const cx = (...a: (string | false | null | undefined)[]) => a.filter(Boolean).join(' ')

/** A value kept in the browser for one person (a collapsed group, a theme). Storage can be blocked, so it never throws. */
export function usePersisted<T>(key: string, initial: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => {
    try {
      const s = localStorage.getItem(key)
      return s === null ? initial : (JSON.parse(s) as T)
    } catch {
      return initial
    }
  })
  const set = useCallback((n: T) => {
    setV(n)
    try {
      localStorage.setItem(key, JSON.stringify(n))
    } catch {
      /* it still works for this visit */
    }
  }, [key])
  return [v, set]
}

/** True on a phone sized window, for the few places where the layout, not only the styling, changes. */
export function useMedia(query: string): boolean {
  const sub = useCallback((f: () => void) => {
    const m = matchMedia(query)
    m.addEventListener('change', f)
    return () => m.removeEventListener('change', f)
  }, [query])
  return useSyncExternalStore(sub, () => matchMedia(query).matches, () => false)
}

/** The element overlays are drawn into: the full screen element when something is full screen, since only it is shown then. */
const overlayRoot = () => document.fullscreenElement ?? document.body
function useOverlayRoot() {
  const [, bump] = useState(0)
  useEffect(() => {
    const f = () => bump((n) => n + 1)
    document.addEventListener('fullscreenchange', f)
    return () => document.removeEventListener('fullscreenchange', f)
  }, [])
  return overlayRoot()
}

/**
 * Marks every sideways scrolling area that really has more to see (`data-more`), so a table on a phone says so in words.
 * A table wrapper (`.dt-wrap`) is also marked (`data-over`) whenever its table is wider than its box, at any scroll position, so
 * the styles can let the wrapper scroll instead of stretching the whole page.
 * Call it once in the shell: it watches the page for tables as they come and go.
 */
export function useScrollHints() {
  useEffect(() => {
    const mark = (el: HTMLElement) => {
      const over = el.scrollWidth > el.clientWidth + 1
      if (String(over) !== el.dataset.over) el.dataset.over = String(over)
      if (!el.classList.contains('scroll-x')) return
      const more = el.scrollWidth > el.clientWidth + 4 && el.scrollLeft + el.clientWidth < el.scrollWidth - 4
      if (String(more) !== el.dataset.more) el.dataset.more = String(more)
    }
    const seen = new WeakSet<Element>()
    const ro = new ResizeObserver((es) => es.forEach((e) => mark(e.target as HTMLElement)))
    const scan = () => document.querySelectorAll<HTMLElement>('.scroll-x, .dt-wrap').forEach((el) => {
      if (seen.has(el)) return
      seen.add(el)
      ro.observe(el)
      if (el.firstElementChild) ro.observe(el.firstElementChild)
      el.addEventListener('scroll', () => mark(el), { passive: true })
      mark(el)
    })
    scan()
    const mo = new MutationObserver(scan)
    mo.observe(document.body, { childList: true, subtree: true })
    return () => { ro.disconnect(); mo.disconnect() }
  }, [])
}

/* ---------- status marks ---------- */

type Tone = 'a' | 'g' | 'w' | 'b'
type Status = 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
const STATUS_TONE: Record<Status, Tone | undefined> = { neutral: undefined, accent: 'a', success: 'g', warning: 'w', danger: 'b' }
const TONE_ICON: Record<Tone, IconName | null> = { a: null, g: null, w: 'alertTriangle', b: 'xCircle' }

/** A small label. Its word carries the meaning; trouble also gets an icon, so it stands out without colour. */
export function Chip({ tone, status, plain, icon, children }: { tone?: Tone; status?: Status; plain?: boolean; icon?: IconName; children: ReactNode }) {
  const t = tone ?? (status ? STATUS_TONE[status] : undefined)
  const glyph = icon ?? (!plain && t ? TONE_ICON[t] : null)
  return <span className={cx('chip', t)}>{glyph && <Icon name={glyph} size={12} />}{children}</span>
}
export const Badge = Chip

export const Dot = ({ tone }: { tone?: Tone }) => <span className={cx('dot', tone)} aria-hidden="true" />

/** A dot and a word: the state of something in a table or a list. */
export function StatusText({ tone, children }: { tone?: Tone; children: ReactNode }) {
  return <span className="status-text"><Dot tone={tone} />{children}</span>
}

/** Work in progress inside a control: the run line of Starting at 14 px. */
export const Spinner = ({ label = 'Working' }: { label?: string }) => <span className="spin" role="status" aria-label={label} />

export function Avatar({ name, size = 28 }: { name: string; size?: number }) {
  const initial = (name.trim()[0] ?? '?').toUpperCase()
  return <span className="avatar" style={{ width: size, height: size, fontSize: Math.round(size * 0.45) }} aria-hidden="true">{initial}</span>
}

export function KeyHint({ keys }: { keys: string | string[] }) {
  const list = Array.isArray(keys) ? keys : keys.split(' ')
  return <span className="keyhint">{list.map((k, i) => <kbd key={i}>{k}</kbd>)}</span>
}

/* ---------- tooltip ---------- */

/** A short label for a control that has no text. Shows on hover and on keyboard focus, never covers its control, Esc hides it. */
export function Tooltip({ text, children, side = 'top' }: { text: string; children: ReactNode; side?: 'top' | 'bottom' | 'right' }) {
  const id = useId()
  const ref = useRef<HTMLSpanElement>(null)
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null)
  const timer = useRef<number>(0)
  const show = (delay: number) => {
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      const r = ref.current?.getBoundingClientRect()
      if (!r) return
      setPos(side === 'right' ? { x: r.right + 8, y: r.top + r.height / 2 } : { x: r.left + r.width / 2, y: side === 'top' ? r.top - 8 : r.bottom + 8 })
    }, delay)
  }
  const hide = () => { window.clearTimeout(timer.current); setPos(null) }
  useEffect(() => () => window.clearTimeout(timer.current), [])
  useEffect(() => {
    if (!pos) return
    const k = (e: KeyboardEvent) => e.key === 'Escape' && hide()
    addEventListener('keydown', k)
    addEventListener('scroll', hide, true)
    return () => { removeEventListener('keydown', k); removeEventListener('scroll', hide, true) }
  }, [pos])
  const root = useOverlayRoot()
  return (
    <span ref={ref} className="tip-wrap" aria-describedby={pos ? id : undefined} onMouseEnter={() => show(450)} onMouseLeave={hide} onFocus={() => show(150)} onBlur={hide} onClick={hide}>
      {children}
      {pos && createPortal(<span id={id} role="tooltip" className={`tooltip tip-${side}`} style={{ left: pos.x, top: pos.y }}>{text}</span>, root)}
    </span>
  )
}

/* ---------- buttons ---------- */

type Variant = 'primary' | 'secondary' | 'quiet' | 'danger'
const VARIANT_CLASS: Record<Variant, string> = { primary: 'pri', secondary: '', quiet: 'quiet', danger: 'danger' }
interface ButtonLook { variant?: Variant; size?: 'sm' | 'md' | 'lg'; icon?: IconName; iconRight?: IconName; block?: boolean }
const look = ({ variant = 'secondary', size = 'md', block }: ButtonLook) => cx(VARIANT_CLASS[variant], size === 'sm' && 'sm', size === 'lg' && 'lg', block && 'block')

/**
 * The button. `variant` says how important it is (one primary per screen area), `loading` blocks a second press and shows a
 * spinner in place of the icon without changing the button's width. Buttons that share one `disabled={busy}` need no `loading`:
 * give `onClick` the promise of its work, and the one that was pressed shows the spinner while it is disabled.
 */
export function Button({ variant, size, icon, iconRight, block, loading: asked, children, className, disabled, type = 'button', onClick, ...rest }: ButtonLook & { loading?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const [pressed, setPressed] = useState(false)
  const press = onClick && ((e: React.MouseEvent<HTMLButtonElement>) => {
    const work: unknown = onClick(e)
    if (!(work instanceof Promise)) return
    setPressed(true)
    const over = () => setPressed(false)
    work.then(over, over)
    return work
  })
  // not before it is disabled: until then the work may still be asking the person to confirm
  const loading = asked || (pressed && !!disabled)
  return (
    <button type={type} className={cx(look({ variant, size, block }), className)} disabled={disabled || loading} aria-busy={loading || undefined} data-loading={loading || undefined} onClick={press} {...rest}>
      {loading ? <span className="spin" aria-hidden="true" /> : icon && <Icon name={icon} />}
      {children != null && <span className="btn-label">{children}</span>}
      {iconRight && !loading && <Icon name={iconRight} />}
    </button>
  )
}

export function EnabledSwitch({ enabled, label, ...props }: {
  enabled: boolean
  label: string
} & Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'disabled' | 'onClick' | 'title'>) {
  return (
    <Button size="sm" variant="quiet" className="enabled-switch" role="switch" aria-checked={enabled} aria-label={label} {...props}>
      <span className="switch-track" aria-hidden="true" />
    </Button>
  )
}

/** A link that looks like a button, for moving to another screen (a button inside a link is not valid HTML). */
export function LinkButton({ variant, size, icon, iconRight, block, children, className, ...rest }: ButtonLook & AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a className={cx('btn', look({ variant, size, block }), className)} {...rest}>
      {icon && <Icon name={icon} />}
      {children != null && <span className="btn-label">{children}</span>}
      {iconRight && <Icon name={iconRight} />}
    </a>
  )
}

/** A button that is only an icon. `label` is its name for screen readers and its tooltip. */
export function IconButton({ icon, label, variant = 'quiet', size = 'md', tip = true, ...rest }: { icon: IconName; label: string; variant?: Variant; size?: 'sm' | 'md'; tip?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  const b = (
    <button type="button" className={cx('icon-btn', look({ variant, size }))} aria-label={label} {...rest}>
      <Icon name={icon} size={size === 'sm' ? 15 : 17} />
    </button>
  )
  return tip ? <Tooltip text={label}>{b}</Tooltip> : b
}

/* ---------- dialogs ---------- */

let openDialogs = 0
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])'

/**
 * For a dialog or drawer: moves focus inside when it opens, keeps Tab inside while it is open, and gives focus back to what had
 * it before. Put the returned ref on the dialog's outer element.
 * A drawer passes `modal: false`: the page beside it stays visible, so it keeps scrolling and Tab can leave the drawer.
 */
export function useDialog<T extends HTMLElement>({ modal = true }: { modal?: boolean } = {}) {
  const ref = useRef<T>(null)
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const el = ref.current
    const items = () => [...(el?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])].filter((x) => x.offsetParent !== null || x === document.activeElement)
    // a field with autofocus already has focus; otherwise the first control under the head takes it, not the Close button
    if (el && !el.contains(document.activeElement)) {
      if (!el.hasAttribute('tabindex')) el.tabIndex = -1
      ;(items().find((x) => !x.closest('.dialog-head, .dhead')) ?? el).focus({ preventScroll: true })
    }
    const onKey = (e: KeyboardEvent) => {
      if (!modal || e.key !== 'Tab' || !el) return
      const list = items()
      if (!list.length) { e.preventDefault(); return }
      const first = list[0], last = list[list.length - 1]
      if (e.shiftKey && (document.activeElement === first || !el.contains(document.activeElement))) { e.preventDefault(); last.focus() }
      else if (!e.shiftKey && (document.activeElement === last || !el.contains(document.activeElement))) { e.preventDefault(); first.focus() }
    }
    document.addEventListener('keydown', onKey)
    // a step that replaces the one with the focused button leaves focus on the body, where Escape is not heard
    const lost = modal && el ? new MutationObserver(() => takeFocusBack(el, document.activeElement, document.body)) : null
    lost?.observe(el!, { childList: true, subtree: true })
    if (modal) {
      openDialogs++
      document.documentElement.classList.add('dialog-open')
    }
    return () => {
      document.removeEventListener('keydown', onKey)
      lost?.disconnect()
      if (modal && --openDialogs === 0) document.documentElement.classList.remove('dialog-open')
      if (before && document.contains(before)) before.focus()
    }
  }, [])
  return ref
}

/**
 * A modal dialog: title, optional description, body, footer buttons. Esc and the close button call `onClose`; Tab stays inside;
 * focus goes back to the button that opened it. `dismiss="none"` keeps it open on a click outside (use it while a save runs).
 */
export function Dialog({ title, description, onClose, children, footer, size = 'md', as = 'div', onSubmit, busy }: {
  title: string; description?: ReactNode; onClose: () => void; children?: ReactNode; footer?: ReactNode; size?: 'sm' | 'md' | 'lg'; as?: 'div' | 'form'; onSubmit?: () => void; busy?: boolean
}) {
  const ref = useDialog<HTMLDivElement>()
  const tid = useId()
  const did = useId()
  const root = useOverlayRoot()
  const Tag = as as 'div'
  return createPortal(
    <div className="modal" onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <Tag
        ref={ref as never} className={`dialog dialog-${size}`} role="dialog" aria-modal="true" aria-labelledby={tid} aria-describedby={description ? did : undefined} tabIndex={-1}
        onKeyDown={(e: React.KeyboardEvent) => { if (e.key === 'Escape' && !busy) { e.stopPropagation(); onClose() } }}
        {...(as === 'form' ? { onSubmit: (e: React.FormEvent) => { e.preventDefault(); onSubmit?.() }, noValidate: true } : {})}
      >
        <header className="dialog-head">
          <div className="col" style={{ gap: 4 }}>
            <h2 id={tid}>{title}</h2>
            {description && <p id={did} className="muted small">{description}</p>}
          </div>
          <IconButton icon="x" label="Close" size="sm" onClick={onClose} disabled={busy} />
        </header>
        {children && <div className="dialog-body">{children}</div>}
        {footer && <footer className="dialog-foot">{footer}</footer>}
      </Tag>
    </div>,
    root,
  )
}

export interface ConfirmOptions {
  title: string
  /** What will happen, in plain words: name the thing and say whether it can be undone. */
  body?: ReactNode
  confirmLabel?: string
  cancelLabel?: string
  tone?: 'danger' | 'primary'
}
let pendingConfirm: { opts: ConfirmOptions; resolve: (ok: boolean) => void } | null = null
const confirmSubs = new Set<() => void>()
const setConfirm = (c: typeof pendingConfirm) => { pendingConfirm = c; confirmSubs.forEach((f) => f()) }

/**
 * Asks before something that cannot be taken back (or is easy to do by accident). It replaces the browser's confirm box:
 * `if (!(await confirmDialog({ title: 'Remove the schedule?', body: '...', tone: 'danger', confirmLabel: 'Remove it' }))) return`.
 */
export function confirmDialog(opts: ConfirmOptions): Promise<boolean> {
  pendingConfirm?.resolve(false)
  return new Promise((resolve) => setConfirm({ opts, resolve }))
}

export function ConfirmHost() {
  const cur = useSyncExternalStore((f) => (confirmSubs.add(f), () => void confirmSubs.delete(f)), () => pendingConfirm)
  if (!cur) return null
  const done = (ok: boolean) => { cur.resolve(ok); setConfirm(null) }
  const { title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel', tone = 'primary' } = cur.opts
  return (
    <Dialog
      title={title} size="sm" onClose={() => done(false)}
      footer={<><Button onClick={() => done(false)} autoFocus={tone === 'danger'}>{cancelLabel}</Button><Button variant={tone === 'danger' ? 'danger' : 'primary'} className={tone === 'danger' ? 'solid' : ''} onClick={() => done(true)} autoFocus={tone !== 'danger'}>{confirmLabel}</Button></>}
    >
      {body && <div className="col" style={{ gap: 'var(--s2)' }}>{typeof body === 'string' ? <p>{body}</p> : body}</div>}
    </Dialog>
  )
}

/* ---------- layout pieces ---------- */

export interface Crumb { label: string; href?: string }

/** The top of a screen: breadcrumbs, the title, one line of description, and the actions on the right. */
/** `description` says what is true now. Pass null while that is not known yet: its line is kept free, so the page does not jump. */
export function PageHeader({ title, description, actions, breadcrumbs }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; breadcrumbs?: Crumb[] }) {
  return (
    <header className="page-head">
      <div className="title">
        {breadcrumbs && breadcrumbs.length > 0 && (
          <nav aria-label="Breadcrumb" className="crumbs">
            {breadcrumbs.map((c, i) => <span key={i}>{c.href ? <a href={c.href}>{c.label}</a> : c.label}{i < breadcrumbs.length - 1 && <Icon name="chevronRight" size={12} />}</span>)}
          </nav>
        )}
        <h1>{title}</h1>
        {description ? <p className="muted">{description}</p> : description === null && <p aria-hidden="true">{'\u00a0'}</p>}
      </div>
      {actions && <div className="row page-actions">{actions}</div>}
    </header>
  )
}
/** The older name, kept for screens that have not moved to PageHeader. */
export function PageHead({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) {
  return <PageHeader title={title} description={sub} actions={children} />
}

/** A boxed group. With a title it gets a header row (title, description, actions); `flush` removes the padding for tables and lists. */
export function Card({ title, description, actions, flush, children, className, ...rest }: { title?: ReactNode; description?: ReactNode; actions?: ReactNode; flush?: boolean; children?: ReactNode; className?: string } & Omit<React.HTMLAttributes<HTMLElement>, 'title'>) {
  const id = useId()
  const head = (title || actions) && (
    <div className={cx('card-head', flush && 'pad')}>
      <div className="col" style={{ gap: 2 }}>
        {title && <h2 id={id}>{title}</h2>}
        {description && <p className="muted small">{description}</p>}
      </div>
      {actions && <div className="row">{actions}</div>}
    </div>
  )
  return <section className={cx('card', flush && 'flush', className)} aria-labelledby={title ? id : undefined} {...rest}>{head}{children}</section>
}

/** One fact about the thing on the page: its name at the left, the fact and what you can do with it at the right. For pages that are a short list of settings. */
export function Facts({ children }: { children: ReactNode }) {
  return <div className="facts">{children}</div>
}
export function Fact({ title, hint, actions, children }: { title: string; hint?: ReactNode; actions?: ReactNode; children: ReactNode }) {
  const id = useId()
  return (
    <section className="fact" aria-labelledby={id}>
      <div className="fact-name"><h2 id={id}>{title}</h2>{hint && <p className="small muted">{hint}</p>}</div>
      <div className="fact-body">{children}</div>
      {actions && <div className="fact-act">{actions}</div>}
    </section>
  )
}

/** A row of controls that belong together (filters and view options above a table, the tools of a canvas). */
export function Toolbar({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return <div role="toolbar" aria-label={label} className={cx('toolbar', className)}>{children}</div>
}
export const ToolbarSpacer = () => <span className="grow" />
export const ToolbarDivider = () => <span className="toolbar-div" role="separator" aria-orientation="vertical" />

export function Stat({ label, value, note }: { label: string; value: ReactNode; note?: ReactNode }) {
  return <div className="stat"><span className="stat-label">{label}</span><span className="stat-value">{value}</span>{note && <span className="stat-note">{note}</span>}</div>
}

export function ProgressBar({ value, max = 100, label }: { value: number; max?: number; label: string }) {
  return <div className="progressbar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={max} aria-valuenow={value}><span style={{ width: `${Math.min(100, (value / max) * 100)}%` }} /></div>
}

/* ---------- empty, loading, error ---------- */

/**
 * For a list or screen with nothing in it. Say what this is, why it is empty, and give the one next action.
 * `title` is what this place holds; the children are why it is empty and what to do. `icon` is accepted and not drawn: words do it.
 */
export function EmptyState({ title, children, action }: { icon?: IconName; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <h3>{title}</h3>
      {children && <p>{children}</p>}
      {action && <div className="row" >{action}</div>}
    </div>
  )
}
export function Empty({ title, children, icon, action }: { title: string; children?: ReactNode; icon?: IconName; action?: ReactNode }) {
  return <EmptyState title={title} icon={icon} action={action}>{children}</EmptyState>
}

export function Skeleton({ w, h = 14, round }: { w?: number | string; h?: number; round?: boolean }) {
  return <span className="skeleton" style={{ width: w ?? '100%', height: h, borderRadius: round ? 999 : undefined }} aria-hidden="true" />
}
export function SkeletonLines({ n = 3 }: { n?: number }) {
  return <div className="col" style={{ gap: 'var(--s3)' }}>{Array.from({ length: n }, (_, i) => <Skeleton key={i} w={i === n - 1 ? '62%' : '100%'} />)}</div>
}

/** What a screen shows while it loads: grey placeholder lines in the shape of the content, not a spinner. */
export function Loading({ what }: { what?: string }) {
  const bad = [...useSyncExternalStore(loadFailures.subscribe, loadFailures.snapshot).values()][0]
  if (bad) return <InlineError title={what ? `Could not load ${what}` : 'Could not load this'} message={bad.message} onRetry={bad.retry} />
  return (
    <div className="loading" role="status" aria-busy="true">
      <span className="sr">{what ? `Loading ${what}` : 'Loading'}</span>
      <SkeletonLines n={4} />
    </div>
  )
}

export const Logo = () => (
  <svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="var(--ink)" /><path d="M18 5L8 18h7l-1 9 10-13h-7z" fill="var(--bg)" /></svg>
)

/** The whole page while the app opens: the mark and a run line with work passing along it. Inside a screen use Loading. */
export function Starting({ what = 'Opening Code Hands AI' }: { what?: string }) {
  // the browser version already shows the same thing when this takes over: then it must not fade in again
  const [late] = useState(() => !document.querySelector('.starting'))
  return (
    <div className={cx('starting', late && 'late')} role="status" aria-busy="true">
      <span className="starting-mark"><Logo /></span>
      <span className="starting-line" aria-hidden="true">{Array.from({ length: 9 }, (_, i) => <i key={i} style={{ '--i': i } as CSSProperties} />)}</span>
      <p className="starting-words">{what}</p>
    </div>
  )
}

/** A failure shown where the content would have been, with what to do next. */
export function InlineError({ title = 'Something went wrong', message, onRetry }: { title?: string; message?: ReactNode; onRetry?: () => void }) {
  return (
    <div className="empty inline-error" role="alert">
      <h3 className="row"><Icon name="alertCircle" size={16} />{title}</h3>
      {message && <p>{message}</p>}
      {onRetry && <Button size="sm" onClick={onRetry}>Try again</Button>}
    </div>
  )
}

const NOTICE_ICON: Record<string, IconName> = { warn: 'alertTriangle', bad: 'alertCircle', good: 'checkCircle', '': 'info' }
export function Notice({ tone, children, action }: { tone?: 'warn' | 'bad' | 'good'; children: ReactNode; action?: ReactNode }) {
  return (
    <div className={`notice ${tone ?? ''}`} role={tone === 'bad' ? 'alert' : undefined}>
      <Icon name={NOTICE_ICON[tone ?? '']} size={16} />
      <div className="notice-body">{children}</div>
      {action}
    </div>
  )
}
export function ErrorBox({ error, onRetry }: { error?: string; onRetry?: () => void }) {
  return error ? <Notice tone="bad" action={onRetry ? <Button size="sm" onClick={onRetry}>Try again</Button> : undefined}>{error}</Notice> : null
}

export function Json({ value }: { value: unknown }) {
  return <pre className="json" tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>
}

/* ---------- forms ---------- */

interface FieldProps { label: string; help?: ReactNode; error?: ReactNode; optional?: boolean; children: ReactElement<{ id?: string; 'aria-describedby'?: string; 'aria-invalid'?: boolean }>; className?: string }

/**
 * A labelled form control with help text and a validation message. The control is the one child (Input, Select, Textarea or a
 * plain element); Field connects the label, the help and the error to it for screen readers.
 */
export function Field({ label, help, error, optional, children, className }: FieldProps) {
  const id = useId()
  const hid = `${id}-h`
  const eid = `${id}-e`
  const describedBy = [help ? hid : '', error ? eid : ''].filter(Boolean).join(' ') || undefined
  const only = Children.only(children)
  return (
    <div className={cx('fieldset', className)}>
      <label htmlFor={id} className="field-label">{label}{optional && <span className="muted"> (optional)</span>}</label>
      {isValidElement(only) ? cloneElement(only, { id, 'aria-describedby': describedBy, 'aria-invalid': error ? true : undefined }) : only}
      {error ? <span id={eid} className="field-error" role="alert"><Icon name="alertCircle" size={13} />{error}</span> : help ? <span id={hid} className="field-help">{help}</span> : null}
    </div>
  )
}
export const Input = ({ className, ...rest }: InputHTMLAttributes<HTMLInputElement>) => <input className={cx('input', className)} {...rest} />
export const Select = ({ className, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) => <select className={cx('input', className)} {...rest} />
export const Textarea = ({ className, ...rest }: TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea className={cx('input', className)} {...rest} />

/** One choice out of a few, as buttons in a row (radio semantics, arrow keys move). */
export function SegmentedControl<T extends string>({ options, value, onChange, label }: { options: { id: T; label: string; icon?: IconName }[]; value: T; onChange: (v: T) => void; label: string }) {
  const move = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0
    if (!d) return
    e.preventDefault()
    const n = options[(i + d + options.length) % options.length]
    onChange(n.id)
    ;(e.currentTarget.parentElement?.querySelectorAll('button')[(i + d + options.length) % options.length] as HTMLElement | undefined)?.focus()
  }
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o, i) => (
        <button key={o.id} type="button" role="radio" aria-checked={value === o.id} tabIndex={value === o.id ? 0 : -1} onClick={() => onChange(o.id)} onKeyDown={(e) => move(e, i)}>
          {o.icon && <Icon name={o.icon} size={14} />}{o.label}
        </button>
      ))}
    </div>
  )
}

/* ---------- tabs ---------- */

/** Tabs with arrow key movement. `tabs` is a list of [id, label] (or [id, label, count]). Put the panel under it and give it role="tabpanel". */
export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: ([T, string] | [T, string, number | undefined])[]; value: T; onChange: (t: T) => void; label: string }) {
  const move = (e: React.KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : e.key === 'Home' ? -i : e.key === 'End' ? tabs.length - 1 - i : 0
    if (!d) return
    e.preventDefault()
    const j = (i + d + tabs.length) % tabs.length
    onChange(tabs[j][0])
    ;(e.currentTarget.parentElement?.querySelectorAll('[role=tab]')[j] as HTMLElement | undefined)?.focus()
  }
  return (
    <div className="tabs" role="tablist" aria-label={label}>
      {tabs.map(([id, text, count], i) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} tabIndex={value === id ? 0 : -1} onClick={() => onChange(id)} onKeyDown={(e) => move(e, i)}>
          {text}{count !== undefined && <span className="tab-count">{count}</span>}
        </button>
      ))}
    </div>
  )
}

/* ---------- data table ---------- */

export interface Column<T> {
  key: string
  header: string
  cell: (row: T) => ReactNode
  /** Makes the column sortable: the value to sort by. */
  sort?: (row: T) => string | number | null | undefined
  align?: 'right'
  /** The row's name: shown as the card title on a phone, and where a row link goes. */
  primary?: boolean
  width?: string
  /** Hidden below 900 px wide, for columns that only repeat what another says. */
  secondary?: boolean
  /** On a phone: `end` is at the right of the name, `bare` needs no label, `wide` takes its own line, `hide` is left out. */
  phone?: 'end' | 'bare' | 'wide' | 'hide'
}

export const compareValues = (a: string | number | null | undefined, b: string | number | null | undefined, dir: 1 | -1) => {
  if (a == null && b == null) return 0
  if (a == null) return 1
  if (b == null) return -1
  const r = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
  return r * dir
}

/**
 * A table with a sticky header, sortable columns, a row action column and keyboard focus. On a phone every row becomes its
 * name and a line of facts. Give a `rowHref` (or `onRowClick`) to make rows open something: the primary
 * column then holds the real link, so the row can be reached and opened with the keyboard.
 */
export function DataTable<T>({ columns, rows, rowKey, rowHref, onRowClick, actions, caption, empty, defaultSort, selectedKey }: {
  columns: Column<T>[]; rows: T[]; rowKey: (r: T) => string; rowHref?: (r: T) => string; onRowClick?: (r: T) => void; actions?: (r: T) => ReactNode
  caption: string; empty?: ReactNode; defaultSort?: { key: string; dir: 'asc' | 'desc' }; selectedKey?: string
}) {
  const [sort, setSort] = useState(defaultSort)
  const shown = useMemo(() => {
    const col = columns.find((c) => c.key === sort?.key)
    if (!col?.sort || !sort) return rows
    const get = col.sort
    const dir = sort.dir === 'asc' ? 1 : -1
    return [...rows].sort((a, b) => compareValues(get(a), get(b), dir))
  }, [rows, sort, columns])
  if (rows.length === 0 && empty) return <>{empty}</>
  const clickable = !!(rowHref || onRowClick)
  const toggle = (key: string) => setSort((s) => (s?.key === key ? (s.dir === 'asc' ? { key, dir: 'desc' } : undefined) : { key, dir: 'asc' }))
  return (
    <div className="dt-wrap">
      <table className="dt">
        <caption className="sr">{caption}</caption>
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.key} scope="col" className={cx(c.align === 'right' && 'num', c.secondary && 'secondary')} style={c.width ? { width: c.width } : undefined} aria-sort={sort?.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : c.sort ? 'none' : undefined}>
                {c.sort ? (
                  <button type="button" className="dt-sort" onClick={() => toggle(c.key)}>
                    {c.header}<Icon name={sort?.key === c.key ? (sort.dir === 'asc' ? 'sortAsc' : 'sortDesc') : 'chevronsUpDown'} size={12} />
                  </button>
                ) : c.header}
              </th>
            ))}
            {actions && <th scope="col" className="dt-actions"><span className="sr">Actions</span></th>}
          </tr>
        </thead>
        <tbody>
          {shown.map((r) => {
            const k = rowKey(r)
            const href = rowHref?.(r)
            return (
              <tr key={k} className={cx(clickable && 'click', selectedKey === k && 'selected')} onClick={clickable ? (e) => { if ((e.target as HTMLElement).closest('a, button, input, select, textarea, summary')) return; if (href) location.hash = href.replace(/^#/, ''); else onRowClick?.(r) } : undefined}>
                {columns.map((c) => (
                  <td key={c.key} data-label={c.header} className={cx(c.align === 'right' && 'num', c.primary && 'dt-primary', c.secondary && 'secondary', c.phone && (c.phone === 'hide' ? 'dt-nophone' : `dt-${c.phone}`))}>
                    {c.primary && href ? <a href={href}>{c.cell(r)}</a> : c.primary && onRowClick ? <button type="button" className="linklike" onClick={() => onRowClick(r)}>{c.cell(r)}</button> : c.cell(r)}
                  </td>
                ))}
                {actions && <td className="dt-actions"><div className="row">{actions(r)}</div></td>}
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

/* ---------- menus ---------- */

export interface MenuItem {
  id?: string
  label: string
  icon?: IconName
  hint?: string
  onSelect?: () => void
  href?: string
  danger?: boolean
  disabled?: boolean
  /** Shows a check and makes it a choice among several. */
  checked?: boolean
  separator?: boolean
  /** A small heading above the next items. */
  heading?: boolean
}

/** A button that opens a list of choices. Arrow keys move, Enter chooses, Esc closes and focus goes back to the button. */
export function Menu({ trigger, items, label, align = 'start', className, triggerClass, width }: { trigger: ReactNode; items: MenuItem[]; label: string; align?: 'start' | 'end'; className?: string; triggerClass?: string; width?: number }) {
  const [open, setOpen] = useState(false)
  const [rect, setRect] = useState<DOMRect | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const id = useId()
  const root = useOverlayRoot()
  const close = useCallback((back = true) => { setOpen(false); if (back) btn.current?.focus() }, [])
  useLayoutEffect(() => { if (open && btn.current) setRect(btn.current.getBoundingClientRect()) }, [open])
  // the first time, the menu is hidden until its place is known, and what is hidden cannot take the focus
  const placed = !!rect
  useEffect(() => {
    if (!open || !placed) return
    const first = list.current?.querySelector<HTMLElement>('[role^=menuitem]:not([aria-disabled=true])')
    ;(list.current?.querySelector<HTMLElement>('[aria-checked=true]') ?? first)?.focus()
    const down = (e: MouseEvent) => { if (!list.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) close(false) }
    const away = () => close(false)
    // only a scroll that moves the button leaves the menu behind: the browser also reports a scroll from just before the click, after the menu is open
    const from = btn.current?.getBoundingClientRect()
    const scrolled = () => { const now = btn.current?.getBoundingClientRect(); if (!from || !now || Math.abs(now.top - from.top) > 1 || Math.abs(now.left - from.left) > 1) close(false) }
    document.addEventListener('mousedown', down)
    addEventListener('resize', away)
    addEventListener('scroll', scrolled, true)
    return () => { document.removeEventListener('mousedown', down); removeEventListener('resize', away); removeEventListener('scroll', scrolled, true) }
  }, [open, placed, close])
  const key = (e: React.KeyboardEvent) => {
    const els = [...(list.current?.querySelectorAll<HTMLElement>('[role^=menuitem]:not([aria-disabled=true])') ?? [])]
    const i = els.indexOf(document.activeElement as HTMLElement)
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
    else if (e.key === 'ArrowDown') { e.preventDefault(); els[(i + 1) % els.length]?.focus() }
    else if (e.key === 'ArrowUp') { e.preventDefault(); els[(i - 1 + els.length) % els.length]?.focus() }
    else if (e.key === 'Home') { e.preventDefault(); els[0]?.focus() }
    else if (e.key === 'End') { e.preventDefault(); els[els.length - 1]?.focus() }
    else if (e.key === 'Tab') close(false)
  }
  const w = width ?? 260
  // a trigger near the bottom of the window opens its menu upwards, or most of it would be out of reach
  const below = rect ? innerHeight - rect.bottom : 0
  const up = !!rect && below < 320 && rect.top > below
  const style: React.CSSProperties = rect
    ? { ...(up ? { bottom: below + rect.height + 6, maxHeight: rect.top - 24 } : { top: rect.bottom + 6, maxHeight: below - 24 }), width: w, ...(align === 'end' ? { right: Math.max(8, innerWidth - rect.right) } : { left: Math.max(8, Math.min(rect.left, innerWidth - w - 8)) }) }
    : { visibility: 'hidden' }
  return (
    <>
      <button ref={btn} type="button" className={cx('menu-trigger', triggerClass)} aria-haspopup="menu" aria-expanded={open} aria-controls={open ? id : undefined} aria-label={label} onClick={() => setOpen((o) => !o)}>{trigger}</button>
      {open && createPortal(
        <div ref={list} id={id} role="menu" aria-label={label} className={cx('menu', className)} style={style} onKeyDown={key}>
          {items.map((it, i) => it.separator ? <div key={i} className="menu-sep" role="separator" /> : it.heading ? <div key={i} className="menu-heading" role="presentation">{it.label}</div> : (
            <MenuRow key={it.id ?? i} item={it} onDone={() => close(false)} />
          ))}
        </div>,
        root,
      )}
    </>
  )
}

function MenuRow({ item: it, onDone }: { item: MenuItem; onDone: () => void }) {
  const choose = () => { if (it.disabled) return; onDone(); it.onSelect?.() }
  const role = it.checked === undefined ? 'menuitem' : 'menuitemradio'
  const common = {
    role, className: cx('menu-item', it.danger && 'danger', it.checked && 'checked'), 'aria-disabled': it.disabled || undefined, 'aria-checked': it.checked === undefined ? undefined : it.checked, tabIndex: -1,
  }
  const inner = <>{it.icon && <Icon name={it.icon} />}<span className="menu-label">{it.label}</span>{it.hint && <span className="menu-hint">{it.hint}</span>}{it.checked && <Icon name="check" size={14} />}</>
  return it.href
    ? <a {...common} href={it.href} onClick={choose}>{inner}</a>
    : <button type="button" {...common} onClick={choose}>{inner}</button>
}

/* ---------- toasts ---------- */

interface ToastItem { id: number; text: string; bad: boolean; action?: { label: string; onClick: () => void } }
let toasts: ToastItem[] = []
let toastId = 0
const toastSubs = new Set<() => void>()
const setToasts = (t: ToastItem[]) => { toasts = t; toastSubs.forEach((f) => f()) }
/** A short message that goes away by itself. `toast('Saved.')`, `toast('That failed.', true)`, or with an action such as Undo. */
export function toast(text: string, opts: boolean | { bad?: boolean; action?: ToastItem['action'] } = false) {
  const o = typeof opts === 'boolean' ? { bad: opts } : opts
  const t: ToastItem = { id: ++toastId, text, bad: !!o.bad, action: o.action }
  setToasts([...toasts.filter((x) => x.text !== text), t].slice(-4))
  setTimeout(() => setToasts(toasts.filter((x) => x.id !== t.id)), t.bad ? 8000 : o.action ? 8000 : 4000)
}
export function Toaster() {
  const list = useSyncExternalStore((f) => (toastSubs.add(f), () => void toastSubs.delete(f)), () => toasts)
  const root = useOverlayRoot()
  // a polite live region that is always there announces each message when it appears
  return createPortal(
    <div className="toasts" role="region" aria-label="Messages">
      <div aria-live="polite" aria-atomic="false">
        {list.map((t) => (
          <div key={t.id} className={cx('toast', t.bad && 'bad')} role={t.bad ? 'alert' : 'status'}>
            <Icon name={t.bad ? 'alertCircle' : 'checkCircle'} size={16} />
            <span className="toast-text">{t.text}</span>
            {t.action && <button type="button" className="quiet sm toast-action" onClick={() => { t.action!.onClick(); setToasts(toasts.filter((x) => x.id !== t.id)) }}>{t.action.label}</button>}
            <button type="button" className="quiet sm toast-x" aria-label="Dismiss" onClick={() => setToasts(toasts.filter((x) => x.id !== t.id))}><Icon name="x" size={14} /></button>
          </div>
        ))}
      </div>
    </div>,
    root,
  )
}

/* ---------- workflow box kinds ---------- */

const KIND_PATH: Record<string, string> = {
  trigger: 'M13 3L5 14h6l-1 7 8-11h-6z',
  agent: 'M5 8h14v11H5zM12 4v4M9.5 13h.01M14.5 13h.01',
  route: 'M3 12h6M9 12l5-6h7M9 12h12M9 12l5 6h7',
  decision: 'M12 3l9 9-9 9-9-9z',
  'for-each': 'M4 8h11a4 4 0 010 8H7M10 13l-3 3 3 3',
  code: 'M8 8l-4 4 4 4M16 8l4 4-4 4M13 6l-2 12',
  review: 'M12 4a4 4 0 100 8 4 4 0 000-8zM4 21c0-4.4 3.6-7 8-7s8 2.6 8 7',
  action: 'M5 12h14M13 6l6 6-6 6',
  tool: 'M4 20l6-6M14 4l6 6-4 4-6-6z',
  wait: 'M12 4a8 8 0 100 16 8 8 0 000-16zM12 8v4l3 2',
}
export const KIND_LABEL: Record<string, string> = { trigger: 'Trigger', agent: 'Agent', route: 'Route', decision: 'Decision', 'for-each': 'For each', code: 'Code step', review: 'Review', action: 'Action', tool: 'Tool', wait: 'Wait' }
export function KindIcon({ kind, size = 16 }: { kind: string; size?: number }) {
  return (
    <svg className="ico" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={KIND_PATH[kind] ?? KIND_PATH.code} />
    </svg>
  )
}

export function Diff({ text }: { text: string }) {
  return (
    <div className="diff" tabIndex={0}>
      {text.split('\n').map((l, i) => (
        <div key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : ''}>
          {l || ' '}
        </div>
      ))}
    </div>
  )
}

/** One screen that fails to draw must not take the menu and every other screen with it. */
export class ScreenError extends Component<{ at: string; children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {}
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  // another address is another chance; the screen itself is not made anew by it
  componentDidUpdate(before: { at: string }) {
    if (before.at !== this.props.at && this.state.error) this.setState({ error: undefined })
  }
  render() {
    return this.state.error ? <InlineError title="This screen could not be shown" message={this.state.error.message} onRetry={() => this.setState({ error: undefined })} /> : this.props.children
  }
}
