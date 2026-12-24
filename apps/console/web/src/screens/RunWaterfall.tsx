/** The list of what a run did, in order, with a bar for when each thing ran and how long it took. One row is chosen. */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Icon, type IconName } from '../icons'
import { KindIcon, Spinner } from '../ui'
import { Segmented, dur, plural, usd } from '../operate-ui'
import { STATE_WORDS, axisOf, barOf, isWait, nameOf, rowsOf, walk, type Show, type Span, type Trace } from '../waterfall'

const ICONS: Partial<Record<Span['kind'], IconName>> = { run: 'workflow', item: 'list', try: 'refresh', model: 'sparkles', tool: 'settings', database: 'database', http: 'external', person: 'user', pause: 'clock', queue: 'clock' }
const STATE_ICON: Partial<Record<Span['state'], IconName>> = { failed: 'xCircle', running: 'play', waiting: 'clock', cancelled: 'minus' }

/** "12 items", or "2 of 12 failed": the number a person looks for. */
function itemsOf(s: Span) {
  const all = s.count ?? s.children.length + (s.hidden ?? 0)
  const bad = s.children.filter((c) => c.state === 'failed').length
  return bad ? <b className="wf-bad">{bad} of {all.toLocaleString()} failed</b> : plural(all, 'item')
}

export function Waterfall({ trace, selected, onSelect, onNear, label, idOf, kindOf, open, setOpen, onMore }: {
  trace: Trace; selected: string; onSelect: (s: Span) => void; /** A row is pointed at: its details can be fetched already. */ onNear: (s: Span) => void; label: (node: string) => string; idOf: (node: string) => string | undefined; kindOf: (node: string) => string | undefined
  open: ReadonlySet<string>; setOpen: (o: Set<string>) => void; onMore: (parent: Span, offset: number, count: number) => Promise<void>
}) {
  const { root, totals } = trace
  const [show, setShow] = useState<Show>('all')
  const [zoom, setZoomTo] = useState(1)
  /** Which part of the time is in sight when zoomed in: 0 is the start, 100 the end. */
  const [pan, setPan] = useState(0)
  const [loading, setLoading] = useState('')
  const tree = useRef<HTMLDivElement>(null)
  const axis = useMemo(() => axisOf(root), [root])
  const rows = useMemo(() => rowsOf(root, open, show), [root, open, show])
  const spans = rows.flatMap((r) => ('more' in r ? [] : [r]))
  const waits = useMemo(() => { let n = 0; walk(root, (s) => { if (isWait(s)) n++ }); return n }, [root])
  const foldable = useMemo(() => { const ids: string[] = []; walk(root, (s) => { if (s !== root && s.children.length) ids.push(s.id) }); return ids }, [root])
  // costs are worth a column only when something cost money
  const costs = root.costUsd > 0
  const current = spans.some((r) => r.span.id === selected) ? selected : 'run'

  // zooming keeps the chosen row's bar in the middle
  const setZoom = (z: number) => {
    const bar = barOf(spans.find((r) => r.span.id === current)!.span, axis, false)
    setZoomTo(z)
    setPan(z > 1 ? Math.min(100, Math.max(0, (((bar.left + bar.width / 2) / 100) * z - 0.5) / (z - 1) * 100)) : 0)
  }
  const toggle = (s: Span, to: boolean) => {
    const next = new Set(open)
    if (to) next.add(s.id); else next.delete(s.id)
    setOpen(next)
    // of a long run nothing inside may be loaded yet: opening the row asks for it
    if (to && s.hidden && !s.children.length) void more(s, 0, s.hidden)
  }
  const focus = (id: string) => tree.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus()
  // a row that a link chose must be in sight, in the list only: the page itself does not jump
  useEffect(() => {
    const box = tree.current
    const el = box?.querySelector<HTMLElement>(`[data-id="${CSS.escape(selected)}"]`)
    if (box && el && (el.offsetTop < box.scrollTop || el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight)) box.scrollTop = el.offsetTop - box.clientHeight / 3
  }, [selected])

  const onKey = (e: React.KeyboardEvent, i: number) => {
    const r = spans[i]!
    const jump = (n: number) => { const t = spans[Math.min(Math.max(n, 0), spans.length - 1)]!; onSelect(t.span); requestAnimationFrame(() => focus(t.span.id)) }
    const keys: Record<string, () => void> = {
      ArrowDown: () => jump(i + 1), ArrowUp: () => jump(i - 1), Home: () => jump(0), End: () => jump(spans.length - 1),
      ArrowRight: () => (r.canOpen && !r.open ? toggle(r.span, true) : r.open ? jump(i + 1) : undefined),
      ArrowLeft: () => { if (r.canOpen && r.open) toggle(r.span, false); else if (r.parents.length) jump(spans.findIndex((x) => x.span.id === r.parents.at(-1))) },
      Enter: () => onSelect(r.span), ' ': () => onSelect(r.span),
    }
    const f = keys[e.key]
    if (f && !e.metaKey && !e.ctrlKey && !e.altKey) { e.preventDefault(); f() }
  }
  const more = async (parent: Span, after: number, n: number) => {
    setLoading(`${parent.id}:${after}`)
    try { await onMore(parent, after, Math.min(n, 200)) } finally { setLoading('') }
  }

  const choices: { value: Show; label: string; count?: number }[] = [
          { value: 'all', label: 'All' }, ...(totals.failed ? [{ value: 'problems' as const, label: 'Problems', count: totals.failed }] : []),
          ...(totals.modelCalls ? [{ value: 'models' as const, label: 'Models' }] : []), ...(waits ? [{ value: 'waits' as const, label: 'Waits' }] : []),
        ]

  return (
    <section className="wf" aria-label="What the run did">
      <div className="wf-bar">
        {choices.length > 1 && <Segmented label="Show" value={show} onChange={setShow} options={choices} />}
        <span className="row wf-tools">
          {foldable.length > 0 && show === 'all' && (foldable.some((id) => !open.has(id))
            ? <button type="button" className="sm quiet icon-btn" aria-label="Open all steps" title="Open all" onClick={() => setOpen(new Set(foldable))}><Icon name="expand" /></button> : <button type="button" className="sm quiet icon-btn" aria-label="Fold all steps" title="Fold all" onClick={() => setOpen(new Set())}><Icon name="shrink" /></button>)}
          <button type="button" className="sm quiet icon-btn" aria-label="Zoom out" title="Zoom out" disabled={zoom <= 1} onClick={() => setZoom(zoom / 2)}><Icon name="minus" /></button>
          <button type="button" className="sm quiet icon-btn" aria-label="Zoom in on the time bars" title="Zoom in on the time bars" disabled={zoom >= 16} onClick={() => setZoom(zoom * 2)}><Icon name="plus" /></button>
        </span>
      </div>
      {zoom > 1 && <label className="wf-pan small muted">Time in sight<input type="range" min={0} max={100} value={pan} onChange={(e) => setPan(Number(e.target.value))} /></label>}
      <div className="wf-scroll" ref={tree} data-costs={costs} style={{ '--zoom': zoom, '--pan': pan / 100 } as React.CSSProperties}>
        <div className="wf-tree" role="tree" aria-label="Steps of the run. Arrow keys move, right opens, left folds.">
          {rows.map((r) => {
            if ('more' in r) {
              const id = `${r.parent.id}:${r.after}`
              return <div key={id} className="wf-more" role="none" style={{ '--depth': r.depth } as React.CSSProperties}><button type="button" className="sm quiet" disabled={!!loading} onClick={() => void more(r.parent, r.after, r.more)}>{loading === id ? <Spinner /> : `Load ${Math.min(r.more, 200).toLocaleString()} of ${r.more.toLocaleString()} more`}</button></div>
            }
            const s = r.span
            const i = spans.indexOf(r)
            const bar = barOf(s, axis, !r.open)
            const words = `${nameOf(s, label)}, ${STATE_WORDS[s.state]}, ${dur(s.ms)}${s.costUsd ? `, ${usd(s.costUsd)}` : ''}${s.slowest ? ', on the slowest path' : ''}`
            return (
              <div key={s.id} className="wf-row" role="treeitem" data-id={s.id} data-state={s.state} data-kind={s.kind} aria-level={r.depth + 1} aria-expanded={r.canOpen ? r.open : undefined} aria-selected={s.id === selected} aria-label={words}
                tabIndex={s.id === current ? 0 : -1} onClick={() => onSelect(s)} onPointerEnter={() => onNear(s)} onKeyDown={(e) => onKey(e, i)} style={{ '--depth': r.depth } as React.CSSProperties}>
                <span className="wf-name">
                  {r.canOpen ? <span className="wf-fold" aria-hidden="true" onClick={(e) => { e.stopPropagation(); toggle(s, !r.open) }}><Icon name={r.open ? 'chevronDown' : 'chevronRight'} size={14} /></span> : <span className="wf-fold" />}
                  {s.kind === 'box' || s.kind === 'loop' ? <KindIcon kind={s.kind === 'loop' ? 'for-each' : kindOf(s.name) ?? 'code'} size={15} /> : <Icon name={ICONS[s.kind] ?? 'code'} size={14} />}
                  <span className="wf-label" title={nameOf(s, label)}>{nameOf(s, label)}</span>
                  {(s.kind === 'box' || s.kind === 'loop') && idOf(s.name) && <span className="wf-id">{idOf(s.name)}</span>}
                  {s.kind === 'box' && r.parents.length === 1 && (s.visit ?? 1) > 1 && <span className="wf-note">visit {s.visit}</span>}
                  {s.kind === 'loop' && <span className="wf-note">{itemsOf(s)}</span>}
                  {s.kind === 'box' && (s.attempt ?? 1) > 1 && <span className="wf-note">{s.attempt} tries</span>}
                  {s.replayed && s.kind !== 'person' && <span className="wf-note">from the record</span>}
                  {STATE_ICON[s.state] && <span className="wf-state"><Icon name={STATE_ICON[s.state]!} size={14} /></span>}
                </span>
                <span className="wf-track" aria-hidden="true" title={s.kind === 'run' ? axis.breaks.map((b) => `Waited ${dur(b.ms)}, drawn short`).join('. ') || undefined : s.slowest ? 'On the slowest path of the run' : undefined}>
                  <span className="wf-lane">
                    {s.kind === 'run' && axis.breaks.map((b) => <span key={b.left} className="wf-gap" style={{ left: `${b.left}%`, width: `${b.width}%` }} />)}
                    <span className="wf-fill" data-wait={isWait(s) || undefined} data-slow={s.slowest || undefined} data-open={r.open || undefined} style={{ left: `${bar.left}%`, width: `${bar.width}%` }} />
                    {bar.parts.filter((p) => p.kind !== 'call').map((p, n) => <span key={n} className="wf-part" data-kind={p.kind} style={{ left: `${p.left}%`, width: `${p.width}%` }} />)}
                  </span>
                </span>
                <span className="wf-ms op-num">{dur(s.ms)}</span>
                {costs && s.costUsd > 0 && <span className="wf-cost op-num">{usd(s.costUsd)}</span>}
              </div>
            )
          })}
          {spans.length === 1 && <p className="small muted wf-none">{show === 'all' ? 'No step has run yet.' : 'Nothing like that in this run.'}</p>}
        </div>
      </div>
    </section>
  )
}
