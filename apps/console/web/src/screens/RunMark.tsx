import { useEffect, useState } from 'react'
import { PUT, useGet } from '../api'
import { Button, Icon, toast } from '../ui'
import { plural } from '../operate-ui'
import { REASONS, SAID, type Look, type Mark, type Reason } from '../judge-words'
import '../judges.css'

/** One person's mark on a run, or on one step of it: good, bad or cannot tell, why, and a note. */

interface OneMark { label: Mark; reasons: Reason[]; note: string | null }
export interface Marks { label: 'pass' | 'fail' | null; note: string | null; mine: OneMark | null; people: number; others: OneMark[] | null }

export const markUrl = (run: string, node?: string) => `/v1/runs/${run}/human-label${node ? `?nodeId=${encodeURIComponent(node)}` : ''}`
const CHOICES: Mark[] = ['pass', 'fail', 'cannot tell']

/** An icon and a word, never a colour alone. */
export function Said({ look, plain }: { look: Look; plain?: boolean }) {
  return <span className="jd-said" data-tone={look.tone} data-plain={plain || undefined}><Icon name={look.icon} size={16} />{look.word}</span>
}

/** `onMarked` hears every save. The mark is saved by the first press; reasons and the note are added to it. */
export function RunMark({ id, node, ask = 'Was this run good?', onRun, onMarked }: { id: string; node?: string; ask?: string; onRun?: boolean; onMarked?: (m: OneMark) => void }) {
  const earlier = useGet<Marks>(markUrl(id, node))
  const [mine, setMine] = useState<OneMark>()
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<string>()
  const from = earlier.data?.mine
  // only the first time: a later load must not take away what is being typed
  useEffect(() => { if (from && !mine) { setMine(from); setNote(from.note ?? '') } }, [from])

  const save = async (key: string, m: OneMark) => {
    setBusy(key)
    try {
      await PUT(markUrl(id).split('?')[0]!, { label: m.label, reasons: m.reasons, ...(m.note ? { note: m.note } : {}), ...(node ? { nodeId: node } : {}) })
      setMine(m)
      toast('Saved.')
      onMarked?.(m)
      // what others said may be shown from now on
      earlier.reload()
    } catch (e) {
      toast((e as Error).message, true)
    } finally {
      setBusy(undefined)
    }
  }
  const d = earlier.data
  const others = d?.others ?? []
  const people = d ? d.people - (d.mine ? 1 : 0) : 0
  const typed = note.trim() || null
  return (
    <section className={`jd-mark${onRun ? ' on-run' : ''}`} aria-label={ask}>
      <div className="jd-mark-row">
        <span>{ask}</span>
        {CHOICES.map((c) => (
          <Button key={c} size="sm" icon={SAID[c].icon} aria-pressed={mine?.label === c} loading={busy === c} disabled={!!busy}
            onClick={() => save(c, { label: c, reasons: c === 'cannot tell' ? [] : mine?.reasons ?? [], note: typed })}>{SAID[c].word}</Button>
        ))}
      </div>
      {mine && mine.label !== 'cannot tell' && (
        <div className="jd-why" role="group" aria-label="Why">
          <span className="small muted">{mine.label === 'fail' ? 'What was wrong?' : 'Anything to add?'}</span>
          {REASONS.map((r) => {
            const on = mine.reasons.includes(r)
            return <Button key={r} size="sm" aria-pressed={on} disabled={!!busy} loading={busy === r} onClick={() => save(r, { ...mine, note: typed, reasons: on ? mine.reasons.filter((x) => x !== r) : [...mine.reasons, r] })}>{r[0]!.toUpperCase() + r.slice(1)}</Button>
          })}
        </div>
      )}
      {mine && (
        <form className="jd-note" onSubmit={(e) => { e.preventDefault(); void save('note', { ...mine, note: typed }) }}>
          <input type="text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Say it in your own words (optional)" aria-label="Note" />
          {typed !== mine.note && <Button type="submit" size="sm" loading={busy === 'note'}>Save the note</Button>}
        </form>
      )}
      {!mine && people > 0 && <p className="small muted">{plural(people, 'person has', 'people have')} marked this. You see what they said after you mark it.</p>}
      {!mine && d && !people && d.label && <p className="small muted">Marked {SAID[d.label].word.toLowerCase()} earlier{d.note ? `: ${d.note}` : '.'}</p>}
      {mine && others.length > 0 && (
        <p className="small muted">
          {others.map((o, i) => <span key={i}>{i > 0 && '; '}{i ? 'another' : 'Another'} person said {SAID[o.label].word.toLowerCase()}{o.reasons.length > 0 && ` (${o.reasons.join(', ')})`}{o.note && `: ${o.note}`}</span>)}.
          {d?.label && mine.label !== 'cannot tell' && d.label !== mine.label && ` Together the marks count as ${SAID[d.label].word.toLowerCase()}.`}
        </p>
      )}
    </section>
  )
}
