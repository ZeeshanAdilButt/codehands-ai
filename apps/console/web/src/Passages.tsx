import { useState } from 'react'
import { pct } from './operate-ui'
import { isObj } from './readable-value'
import './knowledge.css'

export interface Passage { id: string; document: string; title: string; heading?: string; page: number; text: string; match: number; by: Record<string, { rank: number; score: number }> }
export interface Answer { found: boolean; passages: Passage[]; searched: string[]; warnings: string[] }

export const WAY: Record<string, string> = { keyword: 'Words', fuzzy: 'Words with typing mistakes', meaning: 'Meaning' }
const place = (n: number) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ({ 1: 'st', 2: 'nd', 3: 'rd' } as Record<number, string>)[n % 10] ?? 'th'}`

/** Whether this is what a search of documents gave, to draw it as passages and not as fields. */
export const isAnswer = (v: unknown): v is Answer => isObj(v) && Array.isArray(v.passages) && Array.isArray(v.searched) && typeof v.found === 'boolean' && v.passages.every((p) => isObj(p) && typeof p.text === 'string' && isObj(p.by))

function One({ p, base }: { p: Passage; base?: string }) {
  const long = p.text.length > 600
  const [all, setAll] = useState(false)
  const title = <b>{p.title}</b>
  return (
    <li>
      <div className="kn-head">
        <span>{base ? <a href={`#/knowledge/${encodeURIComponent(base)}/${encodeURIComponent(p.document)}`}>{title}</a> : title}{p.heading && p.heading !== p.title && <span className="muted"> {p.heading}</span>}</span>
        <span className="small muted">{pct(p.match)} match, {p.id}{p.page > 1 ? `, page ${p.page}` : ''}</span>
      </div>
      <p className={`kn-text${long && !all ? ' kn-cut' : ''}`}>{p.text}</p>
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
      {answer.passages.length ? <ol className="kn-list">{answer.passages.map((p) => <One key={p.id} p={p} base={base} />)}</ol>
        : <p className="muted">Nothing in the documents fits this well enough.</p>}
    </>
  )
}
