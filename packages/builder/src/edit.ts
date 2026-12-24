import { isMap, isScalar, isSeq, parseDocument, type YAMLSeq } from 'yaml'
import { RESERVED_NODE_IDS, type ComponentRegistry, type ModelSpec } from '@ap/core'

/** One change made on the canvas. The yaml is the source of truth, so every change is an edit of `workflow.yaml`. */
export type CanvasEdit =
  | { op: 'add-box'; use: string; label?: string }
  | { op: 'connect'; from: string; port?: string; to: string }
  | { op: 'disconnect'; from: string; port?: string; to: string }
  | { op: 'delete-box'; id: string }
  | { op: 'set-model'; id: string; model: ModelSpec; models?: Record<string, ModelSpec> }
  | { op: 'set-input'; id: string; in: Record<string, unknown>; over?: string }
  | { op: 'set-config'; id: string; label?: string; config: Record<string, unknown> }
  /** The step runs other code, with the same settings, inputs and arrows. */
  | { op: 'set-use'; id: string; use: string }

export interface EditResult {
  text: string
  /** The id of a box that was added. */
  id?: string
  /** What the edit also did or left behind, in plain words. */
  notes: string[]
}

export class EditError extends Error {}

interface EdgeParts {
  from: string
  port: string
  to: string
}

const EDGE = /^\s*([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*->\s*([A-Za-z0-9_-]+)\s*$/

function partsOf(item: unknown): EdgeParts | undefined {
  if (isScalar(item) && typeof item.value === 'string') {
    const m = EDGE.exec(item.value)
    return m ? { from: m[1], port: m[2] ?? 'default', to: m[3] } : undefined
  }
  if (isMap(item)) {
    const j = item.toJSON() as Partial<EdgeParts>
    return j.from && j.to ? { from: j.from, port: j.port ?? 'default', to: j.to } : undefined
  }
  return undefined
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')

/** A readable box id that is free in this workflow and is not a name the run state uses. */
export function freeBoxId(taken: Iterable<string>, label: string | undefined, use: string): string {
  const used = new Set(taken)
  const base = slug(label ?? '') || slug(use.split('/')[1] ?? use) || 'box'
  let id = /^[a-z]/.test(base) ? base : `box_${base}`
  if ((RESERVED_NODE_IDS as readonly string[]).includes(id)) id = `${id}_box`
  let n = 2
  const first = id
  while (used.has(id)) id = `${first}_${n++}`
  return id
}

/**
 * Applies one canvas change to the text of `workflow.yaml` and returns the new text. Comments and the order of the file
 * are kept. It checks only what it must to write a sane file (the box exists, the component exists); whether the workflow
 * as a whole is right is the compiler's job, and its answer comes back to the screen in plain words.
 */
export function editWorkflowYaml(text: string, edit: CanvasEdit, registry: ComponentRegistry): EditResult {
  const doc = parseDocument(text)
  if (doc.errors.length) throw new EditError(`workflow.yaml could not be read: ${doc.errors[0].message.split('\n')[0]}`)
  const nodes = doc.get('nodes', true)
  if (!isMap(nodes)) throw new EditError('workflow.yaml has no boxes section.')
  const ids = () => nodes.items.map((p) => String((p.key as any)?.value ?? p.key))
  let edges = doc.get('edges', true) as YAMLSeq | undefined
  if (!isSeq(edges)) {
    doc.set('edges', doc.createNode([]))
    edges = doc.get('edges', true) as YAMLSeq
  }
  const asStrings = edges.items.length === 0 ? true : edges.items.every((i) => isScalar(i))
  const has = (id: string) => ids().includes(id)
  const notes: string[] = []

  const sameEdge = (a: EdgeParts, b: { from: string; port: string; to: string }) => a.from === b.from && a.port === b.port && a.to === b.to
  const addEdge = (e: EdgeParts) => edges!.items.push(doc.createNode(asStrings ? `${e.from}${e.port === 'default' ? '' : '.' + e.port} -> ${e.to}` : { from: e.from, port: e.port, to: e.to }))

  switch (edit.op) {
    case 'add-box': {
      if (!registry.has(edit.use)) throw new EditError(`There is no library component called ${edit.use}.`)
      const id = freeBoxId(ids(), edit.label, edit.use)
      // the name of the component in words: code/link-fields becomes "Link fields"
      const words = (edit.use.split('/')[1] ?? edit.use).replace(/-/g, ' ')
      const label = edit.label?.trim() || words.charAt(0).toUpperCase() + words.slice(1)
      doc.setIn(['nodes', id], doc.createNode({ use: edit.use, label }))
      notes.push(`Added the box "${label}" (${id}). It has no arrows and nothing mapped into it yet.`)
      return { text: doc.toString({ lineWidth: 0 }), id, notes }
    }
    case 'connect': {
      if (!has(edit.from)) throw new EditError(`There is no box ${edit.from}.`)
      if (!has(edit.to)) throw new EditError(`There is no box ${edit.to}.`)
      if (edit.from === edit.to) throw new EditError('A box cannot lead to itself. Use a for-each to repeat things.')
      const e = { from: edit.from, port: edit.port || 'default', to: edit.to }
      if (edges.items.some((i) => { const p = partsOf(i); return p && sameEdge(p, e) })) throw new EditError('That arrow is already there.')
      // an exit leads to exactly one box: the new arrow replaces the old one
      const old = edges.items.filter((i) => { const p = partsOf(i); return p && p.from === e.from && p.port === e.port })
      for (const o of old) {
        notes.push(`The exit ${e.port} of ${e.from} led to ${partsOf(o)!.to}. It now leads to ${e.to}.`)
        edges.items.splice(edges.items.indexOf(o), 1)
      }
      addEdge(e)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
    case 'disconnect': {
      const e = { from: edit.from, port: edit.port || 'default', to: edit.to }
      const at = edges.items.findIndex((i) => { const p = partsOf(i); return p && sameEdge(p, e) })
      if (at < 0) throw new EditError('That arrow is not in the workflow.')
      edges.items.splice(at, 1)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
    case 'delete-box': {
      if (!has(edit.id)) throw new EditError(`There is no box ${edit.id}.`)
      const gone = edges.items.filter((i) => { const p = partsOf(i); return p && (p.from === edit.id || p.to === edit.id) })
      if (gone.length) notes.push(`Removed ${gone.length} arrow${gone.length > 1 ? 's' : ''} that touched it.`)
      edges.items = edges.items.filter((i) => !gone.includes(i))
      doc.deleteIn(['nodes', edit.id])
      // other boxes may still read its output; the compiler lists them next
      const reads = doc.toString().includes(`$.nodes.${edit.id}.`)
      if (reads) notes.push(`Some boxes still read from ${edit.id}. The check below lists them: map something else into them.`)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
    case 'set-model': {
      if (!has(edit.id)) throw new EditError(`There is no box ${edit.id}.`)
      doc.setIn(['nodes', edit.id, 'config', 'model'], doc.createNode(edit.model))
      if (edit.models && Object.keys(edit.models).length) {
        doc.setIn(['nodes', edit.id, 'config', 'models'], doc.createNode(edit.models))
      } else {
        doc.deleteIn(['nodes', edit.id, 'config', 'models'])
      }
      notes.push(`Updated model settings on ${edit.id}.`)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
    case 'set-input': {
      if (!has(edit.id)) throw new EditError(`There is no box ${edit.id}.`)
      if (Object.keys(edit.in).length) {
        doc.setIn(['nodes', edit.id, 'in'], doc.createNode(edit.in))
      } else {
        doc.deleteIn(['nodes', edit.id, 'in'])
      }
      if (edit.over !== undefined) {
        const over = edit.over.trim()
        if (over) doc.setIn(['nodes', edit.id, 'over'], over)
        else doc.deleteIn(['nodes', edit.id, 'over'])
      }
      notes.push(`Updated inputs on ${edit.id}.`)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
    case 'set-config': {
      if (!has(edit.id)) throw new EditError(`There is no box ${edit.id}.`)
      if (edit.label !== undefined) {
        const label = edit.label.trim()
        if (label) doc.setIn(['nodes', edit.id, 'label'], label)
        else doc.deleteIn(['nodes', edit.id, 'label'])
      }
      if (Object.keys(edit.config).length) {
        doc.setIn(['nodes', edit.id, 'config'], doc.createNode(edit.config))
      } else {
        doc.deleteIn(['nodes', edit.id, 'config'])
      }
      notes.push(`Updated settings on ${edit.id}.`)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
    case 'set-use': {
      if (!has(edit.id)) throw new EditError(`There is no box ${edit.id}.`)
      if (!registry.has(edit.use)) throw new EditError(`There is no component called ${edit.use}.`)
      doc.setIn(['nodes', edit.id, 'use'], edit.use)
      return { text: doc.toString({ lineWidth: 0 }), notes }
    }
  }
}
