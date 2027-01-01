import { useState } from 'react'
import { pct } from './operate-ui'
import { WAY } from './knowledge'
import { isObj } from './readable-value'
import './knowledge.css'

export interface Passage { id: string; document: string; title: string; heading?: string; page: number; text: string; match: number; by: Record<string, { rank: number; score: number }> }
export interface Answer { found: boolean; passages: Passage[]; searched: string[]; warnings: string[]; sorted?: { model: string; read: number; chosen: number } }

const place = (n: number) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`

/** Whether this is what a search of documents gave, to draw it as passages and not as fields. */
export const isAnswer = (v: unknown): v is Answer => isObj(v) && Array.isArray(v.passages) && Array.isArray(v.searched) && typeof v.found === 'boolean' && v.passages.every((p) => isObj(p) && typeof p.text === 'string' && isObj(p.by))

/** The text of a passage; lines of a Markdown table are drawn as a table. */
export function PassageText({ text, cut }: { text: string; cut?: boolean }) {
  const parts: (string | string[][])[] = []
  for (const line of text.split('\n')) {
    const row = /^\s*\|.*\|\s*$/.test(line) ? line.trim().slice(1, -1).split('|').map((c) => c.trim()) : undefined
    const last = parts[parts.length - 1]
    if (row?.every((c) => /^:?-{2,}:?$/.test(c))) continue
    if (row) { if (Array.isArray(last)) last.push(row); else parts.push([row]) } else if (typeof last === 'string') parts[parts.length - 1] = `${last}\n${line}`; else parts.push(line)
  }
  return (
    <div className={`kn-text${cut ? ' kn-cut' : ''}`}>
      {parts.map((x, i) => typeof x === 'string' ? x.trim() && <p key={i}>{x.trim()}</p> : (
        <div key={i} className="op-scroll"><table className="op-table"><thead><tr>{x[0]!.map((c, j) => <th key={j}>{c}</th>)}</tr></thead><tbody>{x.slice(1).map((r, k) => <tr key={k}>{r.map((c, j) => <td key={j}>{c}</td>)}</tr>)}</tbody></table></div>
      ))}
    </div>
  )
}
/** The headings above a passage, without the first when it only says the title again. */
export const under = (title: string, heading = '') => { const h = heading.split(' > '); return (h[0] === title ? h.slice(1) : h).join(' > ') }

function One({ p, base }: { p: Passage; base?: string }) {
  const long = p.text.length > 600
  const [all, setAll] = useState(false)
  const title = <b>{p.title}</b>
  return (
    <li>
      <div className="kn-head">
        <span>{base ? <a href={`#/knowledge/${encodeURIComponent(base)}/${encodeURIComponent(p.document)}`}>{title}</a> : title}{under(p.title, p.heading) && <span className="muted"> {under(p.title, p.heading)}</span>}</span>
        <span className="small muted">{pct(p.match)} match, {p.id}{p.page > 1 ? `, page ${p.page}` : ''}</span>
      </div>
      <PassageText text={p.text} cut={long && !all} />
      {long && <div><button type="button" className="linklike small" onClick={() => setAll(!all)}>{all ? 'Show less' : 'Show all of it'}</button></div>}
      <span className="small muted">{Object.entries(p.by).map(([m, f]) => `${WAY[m] ?? m}: ${place(f.rank)}`).join(', ')}</span>
    </li>
  )
}

/** Passages in the order they were given to the next step, each with its source and how it was found. */
export function Passages({ answer, base }: { answer: Answer; base?: string }) {
  return (
    <>
      {answer.warnings.map((w) => <p key={w} className="small" style={{ color: 'var(--warn)' }}>{w}</p>)}
      {answer.sorted && answer.passages.length > 0 && <p className="small muted">{answer.sorted.model} read {answer.sorted.read === 1 ? 'one passage' : `${answer.sorted.read} passages`} and sorted them again. {answer.sorted.chosen < answer.passages.length ? `It named ${answer.sorted.chosen} of these as helpful, and the others follow in the order of the search.` : 'The most helpful comes first.'}</p>}
      {answer.passages.length ? <ol className="kn-list">{answer.passages.map((p) => <One key={p.id} p={p} base={base} />)}</ol>
        : <p className="muted">Nothing in the documents fits this well enough.</p>}
    </>
  )
}
