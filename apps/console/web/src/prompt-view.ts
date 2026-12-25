/** What the prompt screens derive from a prompt's versions, its customer texts and the preview. */

/** The version Deploy as draft takes: the draft, else the newest. `versions` are newest first. */
export const draftOf = <V extends { labels: string[] }>(versions: V[]): V | undefined => versions.find((v) => v.labels.includes('draft')) ?? versions[0]

export const writtenBy = (createdBy: string | null | undefined): string => (createdBy === 'builder' || createdBy === 'seed' ? 'from files' : createdBy ?? '')

export type TextMode = 'add' | 'replace'
export interface TextVersion { id: string; version: number | null; text: string; mode: TextMode; note: string | null; createdBy: string | null; createdAt: string; live: boolean; draft: boolean }
export interface CustomerText { key: string; customer: string; name: string | null; live: number | null; draft: number | null; versions: TextVersion[] }

/** The version a customer's text is edited from: the draft, else the live one. None after their text was switched off. */
export const editedText = (t?: CustomerText): TextVersion | undefined => t?.versions.find((v) => v.draft) ?? t?.versions.find((v) => v.live)

/** "version 3 live, version 4 draft". */
export const textState = (t: Pick<CustomerText, 'live' | 'draft'>): string =>
  [t.live !== null && `version ${t.live} live`, t.draft !== null && `version ${t.draft} draft`].filter(Boolean).join(', ') || 'not in use'

/** Where a prompt is used, one entry per workflow and label. */
export interface PromptUse { workflow: string; label: string; version: number | null; boxes: { id: string; label: string; /** Its position in the workflow. */ place?: number; /** The models it asks. */ models?: string[] }[] }

export interface PromptStep { key: string; id: string; label: string; place: number; models: string[] }
/** The steps that use a prompt, per workflow and in the order of the workflow. What is live wins over a draft. */
export function stepsByWorkflow(uses: Record<string, PromptUse[]>): { workflow: string; live: boolean; steps: PromptStep[] }[] {
  const out = new Map<string, { live: boolean; steps: Map<string, PromptStep> }>()
  const all = Object.entries(uses).flatMap(([key, list]) => list.map((u) => ({ key, ...u })))
  for (const u of [...all.filter((x) => x.label === 'live'), ...all.filter((x) => x.label !== 'live')]) {
    const w = out.get(u.workflow) ?? { live: false, steps: new Map<string, PromptStep>() }
    if (u.label === 'live') w.live = true
    for (const b of u.boxes) {
      const at = `${b.id} ${u.key}`
      if (!w.steps.has(at)) w.steps.set(at, { key: u.key, id: b.id, label: b.label, place: b.place ?? 0, models: b.models ?? [] })
    }
    out.set(u.workflow, w)
  }
  return [...out].sort(([a], [b]) => a.localeCompare(b)).map(([workflow, w]) => ({ workflow, live: w.live, steps: [...w.steps.values()].sort((a, b) => a.place - b.place || a.key.localeCompare(b.key)) }))
}

/** The version live runs use, from the live deployments. Undefined when it is in none, or when they differ. */
export function versionInUse(uses: PromptUse[]): number | undefined {
  const live = new Set(uses.filter((u) => u.label === 'live' && u.version !== null).map((u) => u.version!))
  return live.size === 1 ? [...live][0] : undefined
}

/** "Draft reply in answers. Live uses version 2, draft version 4." One line per workflow. */
export function linesOfUse(uses: PromptUse[]): { workflow: string; boxes: string; versions: string }[] {
  return [...new Set(uses.map((u) => u.workflow))].map((workflow) => {
    const mine = uses.filter((u) => u.workflow === workflow)
    const boxes = [...new Set(mine.flatMap((u) => u.boxes.map((b) => b.label)))].join(', ')
    return { workflow, boxes, versions: mine.filter((u) => u.version !== null).map((u) => `${u.label} uses version ${u.version}`).join(', ') }
  })
}

export interface PreviewPiece { from: 'text' | 'value' | 'default' | 'missing'; text: string; name?: string }
export interface Preview { customerName: string | null; customer: string | null; parts: { source: 'prompt' | 'customer' | 'memory'; version: number | null; pieces: PreviewPiece[] }[]; missing: string[]; stops: boolean; gaps: Gaps }
export interface Gap { missing: string[]; stops: boolean }
export interface Gaps { customers: (Gap & { id: string; name: string })[]; nobody: Gap | null }
export interface Shown { from: PreviewPiece['from'] | 'box'; text: string; name?: string }

/** "zip: Contoso, Northwind and messages without a customer". One line per value, with at most five names. */
export function gapLines(gaps: Gaps): string[] {
  const values = [...new Set([...gaps.customers.flatMap((c) => c.missing), ...(gaps.nobody?.missing ?? [])])]
  return values.map((v) => {
    const names = gaps.customers.filter((c) => c.missing.includes(v)).map((c) => c.name)
    const who = names.length > 5 ? [...names.slice(0, 5), `${names.length - 5} more`] : names
    if (gaps.nobody?.missing.includes(v)) who.push('messages without a customer')
    return `${v}: ${who.length > 1 ? `${who.slice(0, -1).join(', ')} and ${who.at(-1)}` : who[0]}`
  })
}

/** What happens to a live run when a value is missing. */
export const gapEffect = (stops: boolean): string =>
  stops ? 'Their live runs stop at this step.' : 'This text is from before runs stopped for that: a live run sends the place as it is written. A new version stops the run.'

/** A part's pieces with the places the box fills in on their own, and without the empty lines that only join the parts. */
export function shownPieces(pieces: PreviewPiece[]): Shown[] {
  const out: Shown[] = pieces.flatMap((p): Shown[] =>
    p.from !== 'text' ? [p] : p.text.split(/(\{\{[^{}]*\}\})/).filter(Boolean).map((text) => (/^\{\{/.test(text) ? { from: 'box', text } : { from: 'text', text })))
  if (out[0]?.from === 'text') out[0] = { ...out[0], text: out[0].text.replace(/^\n+/, '') }
  return out.filter((p) => p.text || p.from !== 'text')
}
