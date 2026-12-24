/** Mapping paths: `$.trigger.from`, `$.nodes.read.lines`, `$.item.text`, `$.index`, `$.run.id`. */
export function isPath(v: unknown): v is string {
  return typeof v === 'string' && (v === '$' || v.startsWith('$.'))
}

export function splitPath(path: string): string[] {
  if (!isPath(path)) throw new Error(`not a path: ${path}`)
  if (path === '$') return []
  return path
    .slice(2)
    .replace(/\[(\d+)\]/g, '.$1')
    .split('.')
    .filter((s) => s.length > 0)
}

export function getPath(root: unknown, path: string): unknown {
  let cur: unknown = root
  for (const seg of splitPath(path)) {
    if (cur === null || cur === undefined) return undefined
    cur = (cur as Record<string, unknown>)[seg]
  }
  return cur
}

/** Fills `{{name}}` and `{{a.b}}` in a prompt template. Objects are written as JSON. Unknown names stay visible. */
export function renderTemplate(template: string, vars: Record<string, unknown> = {}): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_.]+)\s*\}\}/g, (whole, name: string) => {
    let cur: unknown = vars
    for (const seg of name.split('.')) {
      if (cur === null || cur === undefined) return whole
      cur = (cur as Record<string, unknown>)[seg]
    }
    if (cur === undefined) return whole
    return typeof cur === 'string' ? cur : JSON.stringify(cur, null, 2)
  })
}

/** True when `key` is a field anywhere inside `value`. The same rule prompt metrics use to tie a person's change to a box. */
export function hasField(value: unknown, key: string): boolean {
  if (!value || typeof value !== 'object') return false
  if (!Array.isArray(value) && Object.hasOwn(value, key)) return true
  return Object.values(value).some((v) => hasField(v, key))
}

/** The first value under `key` anywhere inside `value`. */
function fieldIn(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object') return undefined
  if (!Array.isArray(value) && Object.hasOwn(value, key)) return (value as Record<string, unknown>)[key]
  for (const v of Object.values(value)) if (hasField(v, key)) return fieldIn(v, key)
  return undefined
}

/**
 * The step that gave a field its value, out of the steps that ran, newest first. That is the last one with the field, unless it
 * only handed on what a step before it had given already: a draft that repeats the category did not choose the category.
 */
export function makerOf<S extends { node_id: string; output: unknown }>(newestFirst: S[], field: string): S | undefined {
  let maker: S | undefined
  for (const step of newestFirst) {
    if (!hasField(step.output, field)) continue
    if (!maker) maker = step
    // another visit of the same step is another item, even where the value is the same
    else if (step.node_id !== maker.node_id) {
      if (JSON.stringify(fieldIn(step.output, field)) !== JSON.stringify(fieldIn(maker.output, field))) break
      maker = step
    }
  }
  return maker
}
