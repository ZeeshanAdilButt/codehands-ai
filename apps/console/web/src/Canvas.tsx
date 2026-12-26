import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Background, Controls, Handle, MarkerType, MiniMap, Panel, Position, ReactFlow, ReactFlowProvider, applyNodeChanges, useNodesInitialized, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react'
import '@xyflow/react/dist/style.css'
import type { BoxStat } from './canvas-stats'
import { UndoStack } from './history'
import { modelLabel } from './RunWith'
import { Icon, KIND_LABEL, KindIcon, Menu, ToolbarDivider, Tooltip, type IconName } from './ui'
import { BOX_H, BOX_W, assignRanks, chooseCols, computeFit, layoutGraph, type Bounds, type Pos } from './layout'

export interface GNode { id: string; label: string; kind: string; use: string; needsCode: boolean; exits: string[]; x: number; y: number }
export interface GEdge { id: string; from: string; port: string; to: string }
export interface Graph { nodes: GNode[]; edges: GEdge[] }

type BoxData = { n: GNode; selected: boolean; status?: string; note?: string; stat?: BoxStat; editable?: boolean; vertical?: boolean }

const STATUS: Record<string, { label: string; icon: IconName; tone: 'good' | 'bad' | 'warn' | '' }> = {
  ok: { label: 'Done', icon: 'checkCircle', tone: 'good' }, finished: { label: 'Done', icon: 'checkCircle', tone: 'good' },
  failed: { label: 'Failed', icon: 'xCircle', tone: 'bad' },
  running: { label: 'Running', icon: 'clock', tone: 'warn' }, waiting: { label: 'Waiting', icon: 'clock', tone: 'warn' }, queued: { label: 'Queued', icon: 'clock', tone: 'warn' },
}
const usdShort = (n: number) => (n === 0 ? '$0' : n < 0.01 ? '<$0.01' : `$${n.toFixed(n < 1 ? 3 : 2)}`)

const Box = memo(function Box({ data }: NodeProps<Node<BoxData>>) {
  const { n, selected, status, note, stat, editable, vertical } = data
  const inPos = vertical ? Position.Top : Position.Left
  const outPos = vertical ? Position.Bottom : Position.Right
  const exits = n.exits.length ? n.exits : ['default']
  const st = status ? STATUS[status] ?? { label: status, icon: 'info' as IconName, tone: '' as const } : undefined
  const cls = ['box', selected ? 'sel' : '', n.needsCode ? 'needs' : '', status ? `st-${status}` : ''].join(' ')
  const meta = stat && (stat.model || stat.runs)
  return (
    <div className={cls} title={n.label}>
      {n.kind !== 'trigger' && <Handle type="target" position={inPos} />}
      <div className="box-head">
        <span className="box-kind"><span className="box-tile"><KindIcon kind={n.kind} size={15} /></span>{KIND_LABEL[n.kind] ?? n.kind}</span>
        {n.needsCode ? <span className="box-state warn"><Icon name="alertTriangle" size={12} />Needs code</span>
          : st ? <span className={`box-state ${st.tone}`}><Icon name={st.icon} size={12} />{st.label}</span> : null}
      </div>
      <div className="name">{n.label}</div>
      <div className="use">{n.use}</div>
      {note && <div className="box-note">{note}</div>}
      {meta && (
        <div className="box-meta">
          {stat.model && <span title="Model">{modelLabel(stat.model)}</span>}
          {stat.successRate != null && <span title="Success rate"><Icon name="checkCircle" size={11} />{Math.round(stat.successRate * 100)}%</span>}
          {stat.successRate === null && stat.runs ? <span title="Too few finished runs for a success rate">{stat.runs} {stat.runs === 1 ? 'run' : 'runs'}</span> : null}
          {stat.costUsd && stat.runs ? <span title="Cost so far">{usdShort(stat.costUsd)}</span> : null}
        </div>
      )}
      {editable ? exits.map((x, i) => (
        <Handle key={x} id={x} type="source" position={outPos} style={{ [vertical ? 'left' : 'top']: `${((i + 1) / (exits.length + 1)) * 100}%` }} aria-label={`Exit ${x} of ${n.label}`}>
          {exits.length > 1 && <span className={vertical ? 'exit-label v' : 'exit-label'}>{x}</span>}
        </Handle>
      )) : <Handle type="source" position={outPos} />}
    </div>
  )
})
const nodeTypes = { box: Box }

export interface Editing {
  /** Dragged from an exit of one box to another box. */
  onConnect: (from: string, port: string, to: string) => void
  selectedEdge?: string | null
  onSelectEdge: (id: string | null) => void
  /** The Add box button in the toolbar. */
  onAddBox?: () => void
  /** Delete or Backspace with boxes selected; the screen asks for confirmation. */
  onDeleteBoxes?: (ids: string[]) => void
  /** Delete or Backspace with an arrow selected. */
  onDeleteEdge?: (id: string) => void
}

/** Smallest zoom at which box text is still readable. A flow too big for it is fitted to its first part instead. */
const MIN_ZOOM = 0.7
const PAD = 24
/** Room kept free above the boxes for the toolbar. */
const TOOLBAR = 52
/** Height of a box that shows no numbers and no note under its name. */
const BARE_H = 104
const GRID = 12

interface Props {
  graph: Graph
  selected?: string | null
  onSelect?: (id: string) => void
  statuses?: Record<string, string>
  notes?: Record<string, string>
  /** Model, success rate and cost shown on each box. */
  stats?: Record<string, BoxStat>
  editing?: Editing
  /** Rendered inside the canvas, so that it stays visible (and usable) in full screen. */
  drawer?: ReactNode
  /** Undo and redo history shared with the screen (it adds its own entries for arrow changes). */
  history?: UndoStack
  /** Where moved boxes are remembered in this browser, so a layout survives a reload. */
  layoutKey?: string
  /** Fill the height of the parent instead of the window. */
  fill?: boolean
}

const typing = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))

const readLayout = (key: string | undefined): Record<string, Pos> => {
  if (!key) return {}
  try {
    return JSON.parse(localStorage.getItem(`jiffy-layout:${key}`) ?? '{}') ?? {}
  } catch { return {} }
}
const writeLayout = (key: string | undefined, pos: Record<string, Pos>) => {
  if (!key) return
  try {
    if (Object.keys(pos).length) localStorage.setItem(`jiffy-layout:${key}`, JSON.stringify(pos))
    else localStorage.removeItem(`jiffy-layout:${key}`)
  } catch { /* storage can be blocked: the layout then lasts for this visit only */ }
}

function Inner({ graph, selected, onSelect, statuses, notes, stats, editing, size, full, onFull, hist, layoutKey }: Omit<Props, 'drawer' | 'history' | 'fill'> & { size: { w: number; h: number }; full: boolean; onFull: () => void; hist: UndoStack }) {
  const rf = useReactFlow<Node<BoxData>, Edge>()
  const initialized = useNodesInitialized()
  const shape = graph.nodes.map((n) => n.id).join('|') + '#' + graph.edges.map((e) => `${e.from}.${e.port}>${e.to}`).join('|')
  const moved = useRef<Record<string, Pos>>(readLayout(layoutKey))
  const dragFrom = useRef<Record<string, Pos>>({})
  const [layoutTick, setLayoutTick] = useState(0)
  const [fitTick, setFitTick] = useState(0)
  const [selIds, setSelIds] = useState<string[]>([])
  const [snapOn, setSnapOn] = useState(() => { try { return localStorage.getItem('jiffy-snap') !== 'off' } catch { return true } })
  useSyncExternalStore(hist.subscribe, hist.snapshot)

  // where the boxes go: a layered layout sized to the canvas. A box the owner dragged keeps its place until Tidy.
  const ranks = useMemo(() => Math.max(-1, ...assignRanks(graph.nodes, graph.edges).values()) + 1, [shape])
  const cols = chooseCols(ranks, size.w || 1000, MIN_ZOOM, PAD)
  const bare = !stats && !notes
  const base = useMemo(() => layoutGraph(graph.nodes, graph.edges, cols, bare ? BARE_H : BOX_H), [shape, cols, layoutTick, bare])
  useEffect(() => {
    const keep = new Set(graph.nodes.map((n) => n.id))
    moved.current = Object.fromEntries(Object.entries(moved.current).filter(([id]) => keep.has(id)))
  }, [shape])

  const [nodes, setNodes] = useState<Node<BoxData>[]>([])
  useEffect(() => {
    setNodes((prev) => graph.nodes.map((n) => {
      const old = prev.find((p) => p.id === n.id)
      const position = moved.current[n.id] ?? base.get(n.id) ?? { x: n.x, y: n.y }
      return {
        id: n.id, type: 'box', position, measured: old?.measured, selected: old?.selected, ariaLabel: `${KIND_LABEL[n.kind] ?? n.kind} step: ${n.label}. Press Enter to open it.`,
        data: { n, selected: selected === n.id, status: statuses?.[n.id], note: notes?.[n.id], stat: stats?.[n.id], editable: !!editing, vertical: cols === 1 && graph.nodes.length > 1 }, draggable: true,
      }
    }))
  }, [graph, base, cols, selected, statuses, notes, stats, !!editing])

  // an arrow that runs backwards (a wrap to the next row, or a loop) gets its own track, so arrows into one box do not share a line
  const edges: Edge[] = useMemo(() => {
    const at = new Map(nodes.map((n) => [n.id, n.position]))
    const back = graph.edges.filter((e) => (at.get(e.to)?.x ?? 0) <= (at.get(e.from)?.x ?? 0))
    const perTarget = new Map<string, number>()
    for (const e of back) perTarget.set(e.to, (perTarget.get(e.to) ?? 0) + 1)
    const seen = new Map<string, number>()
    const hot = new Set([...selIds, ...(selected ? [selected] : [])])
    return graph.edges.map((e) => {
      let stepPosition = 0.5
      if (back.includes(e)) {
        const k = seen.get(e.to) ?? 0
        seen.set(e.to, k + 1)
        stepPosition = (k + 1) / ((perTarget.get(e.to) ?? 1) + 1)
      }
      return {
        id: e.id, source: e.from, target: e.to, label: e.port === 'default' ? undefined : e.port, type: 'smoothstep', pathOptions: { stepPosition },
        labelBgPadding: [6, 3] as [number, number], labelBgBorderRadius: 6, className: hot.has(e.from) || hot.has(e.to) ? 'hot' : undefined,
        ariaLabel: `Arrow from ${graph.nodes.find((n) => n.id === e.from)?.label ?? e.from} to ${graph.nodes.find((n) => n.id === e.to)?.label ?? e.to}${e.port === 'default' ? '' : `, exit ${e.port}`}`,
        ...(editing ? { sourceHandle: e.port, selected: editing.selectedEdge === e.id, interactionWidth: 24 } : {}),
        markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
      } as Edge
    })
  }, [graph, nodes, editing?.selectedEdge, !!editing, selIds, selected])

  const fit = useCallback(() => {
    const live = rf.getNodes()
    if (!live.length || !size.w || !size.h) return
    const x0 = Math.min(...live.map((n) => n.position.x)), y0 = Math.min(...live.map((n) => n.position.y))
    const b: Bounds = { x: x0, y: y0, w: Math.max(...live.map((n) => n.position.x + (n.measured?.width ?? BOX_W))) - x0, h: Math.max(...live.map((n) => n.position.y + (n.measured?.height ?? BOX_H))) - y0 }
    void rf.setViewport(computeFit(b, size, { padding: PAD, top: TOOLBAR, minZoom: MIN_ZOOM, maxZoom: 1 }), { duration: 0 })
  }, [rf, size.w, size.h])

  // fit on mount, when the container changes size, when boxes are added or removed, after Tidy and on the Fit button
  useEffect(() => { if (initialized && nodes.length) fit() }, [initialized, nodes.length, shape, size.w, size.h, cols, bare, layoutTick, fitTick, fit])

  /** Puts boxes at positions, remembers them, and returns what they were. */
  const place = useCallback((to: Record<string, Pos>) => {
    setNodes((ns) => ns.map((n) => (to[n.id] ? { ...n, position: to[n.id] } : n)))
    moved.current = { ...moved.current, ...to }
    writeLayout(layoutKey, moved.current)
  }, [layoutKey])
  const positions = (ids?: string[]) => Object.fromEntries(rf.getNodes().filter((n) => !ids || ids.includes(n.id)).map((n) => [n.id, { ...n.position }]))
  const record = (label: string, from: Record<string, Pos>, to: Record<string, Pos>) => hist.push({ label, undo: () => place(from), redo: () => place(to) })

  const tidy = () => {
    const from = positions()
    moved.current = {}
    writeLayout(layoutKey, {})
    setLayoutTick((t) => t + 1)
    hist.push({ label: 'Tidy', undo: () => place(from), redo: () => { moved.current = {}; writeLayout(layoutKey, {}); setLayoutTick((t) => t + 1) } })
  }

  const align = (how: 'left' | 'top' | 'centerX' | 'centerY' | 'spreadX' | 'spreadY') => {
    const chosen = rf.getNodes().filter((n) => selIds.includes(n.id))
    if (chosen.length < 2) return
    const w = (n: Node) => n.measured?.width ?? BOX_W
    const h = (n: Node) => n.measured?.height ?? BOX_H
    const from = positions(selIds)
    const to: Record<string, Pos> = {}
    const snap = (v: number) => (snapOn ? Math.round(v / GRID) * GRID : v)
    if (how === 'left') { const x = Math.min(...chosen.map((n) => n.position.x)); chosen.forEach((n) => (to[n.id] = { x, y: n.position.y })) }
    else if (how === 'top') { const y = Math.min(...chosen.map((n) => n.position.y)); chosen.forEach((n) => (to[n.id] = { x: n.position.x, y })) }
    else if (how === 'centerX') { const c = chosen.reduce((s, n) => s + n.position.x + w(n) / 2, 0) / chosen.length; chosen.forEach((n) => (to[n.id] = { x: snap(c - w(n) / 2), y: n.position.y })) }
    else if (how === 'centerY') { const c = chosen.reduce((s, n) => s + n.position.y + h(n) / 2, 0) / chosen.length; chosen.forEach((n) => (to[n.id] = { x: n.position.x, y: snap(c - h(n) / 2) })) }
    else {
      const horizontal = how === 'spreadX'
      const sorted = [...chosen].sort((a, b) => (horizontal ? a.position.x - b.position.x : a.position.y - b.position.y))
      const first = horizontal ? sorted[0].position.x : sorted[0].position.y
      const last = sorted[sorted.length - 1]
      const end = horizontal ? last.position.x + w(last) : last.position.y + h(last)
      const total = sorted.reduce((s, n) => s + (horizontal ? w(n) : h(n)), 0)
      const gap = (end - first - total) / (sorted.length - 1)
      let at = first
      for (const n of sorted) { to[n.id] = horizontal ? { x: snap(at), y: n.position.y } : { x: n.position.x, y: snap(at) }; at += (horizontal ? w(n) : h(n)) + gap }
    }
    place(to)
    record('Align', from, to)
  }

  // keyboard: undo, redo, delete. Only when nobody is typing and no dialog is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (typing(e.target) || document.querySelector('.modal, .palette-scrim')) return
      const mod = e.ctrlKey || e.metaKey
      if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); void (e.shiftKey ? hist.redo() : hist.undo()) }
      else if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); void hist.redo() }
      else if ((e.key === 'Delete' || e.key === 'Backspace') && editing && !mod) {
        if (editing.selectedEdge && editing.onDeleteEdge) { e.preventDefault(); editing.onDeleteEdge(editing.selectedEdge) }
        else if (selIds.length && editing.onDeleteBoxes) { e.preventDefault(); editing.onDeleteBoxes(selIds) }
      }
    }
    addEventListener('keydown', onKey)
    return () => removeEventListener('keydown', onKey)
  }, [hist, editing, selIds])

  const many = selIds.length > 1
  const tb = (icon: IconName, label: string, onClick: () => void, o: { disabled?: boolean; pressed?: boolean; text?: string; tip?: string } = {}) => (
    <Tooltip text={o.tip ?? label} side="bottom">
      <button className={o.pressed ? 'sm on' : 'sm'} onClick={onClick} disabled={o.disabled} aria-label={label} aria-pressed={o.pressed}><Icon name={icon} size={15} /><span className="tb-text">{o.text ?? label}</span></button>
    </Tooltip>
  )

  return (
    <ReactFlow
      nodes={nodes} edges={edges} nodeTypes={nodeTypes}
      onNodesChange={(c) => setNodes((ns) => applyNodeChanges(c, ns))}
      onNodeDragStart={(_, nd, all) => { dragFrom.current = Object.fromEntries((all.length ? all : [nd]).map((n) => [n.id, { ...(moved.current[n.id] ?? base.get(n.id) ?? n.position) }])) }}
      onNodeDragStop={(_, nd, all) => {
        const to = Object.fromEntries((all.length ? all : [nd]).map((n) => [n.id, { ...n.position }]))
        const from = dragFrom.current
        moved.current = { ...moved.current, ...to }
        writeLayout(layoutKey, moved.current)
        if (Object.keys(to).some((id) => from[id] && (from[id].x !== to[id].x || from[id].y !== to[id].y))) record(Object.keys(to).length > 1 ? 'Move steps' : 'Move step', from, to)
      }}
      snapToGrid={snapOn} snapGrid={[GRID, GRID]} onSelectionChange={({ nodes: s }) => setSelIds((old) => (old.join() === s.map((n) => n.id).join() ? old : s.map((n) => n.id)))}
      nodesDraggable nodesConnectable={!!editing} elementsSelectable deleteKeyCode={null} minZoom={0.2} maxZoom={1.5}
      onConnect={(c) => editing?.onConnect(c.source, c.sourceHandle ?? 'default', c.target)}
      onEdgeClick={(_, ed) => editing?.onSelectEdge(ed.id)} onPaneClick={() => editing?.onSelectEdge(null)}
      onNodeClick={(e, nd) => { if (!(e.ctrlKey || e.metaKey || e.shiftKey)) onSelect?.(nd.id) }} proOptions={{ hideAttribution: true }}
      onKeyDown={(e) => { const el = (e.target as HTMLElement).closest?.('.react-flow__node'); if ((e.key === 'Enter' || e.key === ' ') && el && e.target === el) { e.preventDefault(); onSelect?.(el.getAttribute('data-id')!) } }}
    >
      <Background gap={18} size={1} />
      <Controls showInteractive={false} showFitView={false} position="top-right" orientation="horizontal" />
      {/* a small workflow fits on the screen: there the map would only cover its last steps */}
      {nodes.length > 12 && <MiniMap style={{ width: 160, height: 100 }} pannable zoomable ariaLabel="Overview of the whole workflow" nodeColor="var(--muted)" nodeStrokeWidth={0} />}
      <Panel position="top-left" className="canvas-tools">
        <div role="toolbar" aria-label="Canvas tools" className="toolbar" style={{ gap: 2 }}>
          {editing?.onAddBox && tb('plus', 'Add step', editing.onAddBox)}
          {tb('tidy', 'Tidy', tidy, { tip: 'Lay the steps out again' })}
          {tb('fit', 'Fit', () => setFitTick((t) => t + 1), { tip: 'Fit the whole flow in view' })}
          <ToolbarDivider />
          {tb('undo', 'Undo', () => void hist.undo(), { disabled: !hist.canUndo, text: 'Undo', tip: hist.nextUndo ? `Undo: ${hist.nextUndo} (Ctrl+Z)` : 'Nothing to undo' })}
          {tb('redo', 'Redo', () => void hist.redo(), { disabled: !hist.canRedo, text: 'Redo', tip: hist.nextRedo ? `Redo: ${hist.nextRedo} (Ctrl+Shift+Z)` : 'Nothing to redo' })}
          <ToolbarDivider />
          {tb('magnet', snapOn ? 'Snap on' : 'Snap off', () => { setSnapOn(!snapOn); try { localStorage.setItem('jiffy-snap', snapOn ? 'off' : 'on') } catch { /* fine */ } }, { pressed: snapOn, tip: 'Snap steps to a grid when you move them' })}
          <Menu label="Align the selected steps" align="start" width={230}
            triggerClass={many ? 'tb-trigger' : 'tb-trigger dim'} trigger={<><Icon name="alignLeft" size={15} /><span className="tb-text">Align</span></>}
            items={many ? [
              { label: 'Left edges', icon: 'alignLeft', onSelect: () => align('left') }, { label: 'Top edges', icon: 'alignTop', onSelect: () => align('top') },
              { label: 'Centre across', icon: 'alignCenter', onSelect: () => align('centerX') }, { label: 'Centre down', icon: 'alignCenter', onSelect: () => align('centerY') },
              ...(selIds.length > 2 ? [{ label: 'Space evenly across', icon: 'alignLeft' as const, onSelect: () => align('spreadX') }, { label: 'Space evenly down', icon: 'alignTop' as const, onSelect: () => align('spreadY') }] : []),
            ] : [{ label: 'Select two or more steps first (Shift and drag, or Ctrl and click)', heading: true }]} />
          <ToolbarDivider />
          {tb(full ? 'shrink' : 'expand', full ? 'Exit full screen' : 'Full screen', onFull, { pressed: full, text: full ? 'Exit full screen' : 'Full screen', tip: full ? 'Leave full screen (Esc)' : 'Full screen (F)' })}
        </div>
      </Panel>
    </ReactFlow>
  )
}

/**
 * The workflow as boxes and arrows. It fits itself to its container (on load, on resize, when boxes change, on the Fit button),
 * lays long flows out in rows, lets boxes be dragged (several at once with a selection), snaps and aligns them, remembers the
 * layout, undoes and redoes, and goes full screen with the Full screen button or the F key (Esc leaves).
 * Read only unless `editing` is given: then exits can be dragged to other boxes, arrows picked and boxes deleted.
 */
export function Canvas({ className = '', drawer, history, layoutKey, fill, ...rest }: Props & { className?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const own = useRef<UndoStack | undefined>(undefined)
  own.current ??= new UndoStack()
  const hist = history ?? own.current
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [full, setFull] = useState(false)
  const native = useRef(false)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => setSize((s) => (s.w === el.clientWidth && s.h === el.clientHeight ? s : { w: el.clientWidth, h: el.clientHeight }))
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    measure()
    return () => ro.disconnect()
  }, [])

  const enter = useCallback(() => {
    setFull(true)
    const el = ref.current
    // the overlay already fills the window; the Fullscreen API also hides the browser's own bars
    if (el?.requestFullscreen) el.requestFullscreen().then(() => { native.current = true }, () => { native.current = false })
  }, [])
  const leave = useCallback(() => {
    native.current = false
    if (document.fullscreenElement === ref.current) void document.exitFullscreen().catch(() => undefined)
    setFull(false)
  }, [])
  const toggle = useCallback(() => (full ? leave() : enter()), [full, enter, leave])

  useEffect(() => {
    const onFs = () => { if (native.current && document.fullscreenElement !== ref.current) { native.current = false; setFull(false) } }
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
      if ((e.key === 'f' || e.key === 'F') && !typing(e.target) && !document.querySelector('.modal')) { e.preventDefault(); toggle() }
      // Esc in the overlay (the browser handles Esc itself in real full screen). An open box drawer takes the first Esc.
      if (e.key === 'Escape' && full && !native.current && !ref.current?.querySelector('.drawer')) leave()
    }
    const onCmd = () => toggle()
    document.addEventListener('fullscreenchange', onFs)
    addEventListener('keydown', onKey)
    addEventListener('jiffy:fullscreen', onCmd)
    return () => { document.removeEventListener('fullscreenchange', onFs); removeEventListener('keydown', onKey); removeEventListener('jiffy:fullscreen', onCmd) }
  }, [full, toggle, leave])

  useEffect(() => {
    if (!full) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [full])
  // leaving the page while full screen must not leave the browser stuck in it
  useEffect(() => () => { if (document.fullscreenElement === ref.current) void document.exitFullscreen().catch(() => undefined) }, [])

  return (
    <div ref={ref} className={`stage ${rest.editing ? 'editing' : ''} ${full ? 'full' : ''} ${fill ? 'fill' : ''} ${className}`}>
      <ReactFlowProvider>
        <Inner {...rest} size={size} full={full} onFull={toggle} hist={hist} layoutKey={layoutKey} />
      </ReactFlowProvider>
      {drawer}
    </div>
  )
}
