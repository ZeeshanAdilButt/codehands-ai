/** An email or document as it came in, drawn as what it is and not as a list of fields. */
import type { ReactNode } from 'react'
import { HiddenText, Readable } from './Readable'
import { asDate, type FieldOrder } from './readable-value'
import { hasFiles, originalOf } from './review-fields'

const asItIs = (text: string): ReactNode => <HiddenText text={text} />

/** `paint` draws a piece of text, so that Review can mark the values that were read from it. */
export function Original({ value, paint = asItIs, order }: { value: unknown; paint?: (text: string) => ReactNode; order?: FieldOrder }) {
  if (value === null || value === undefined) return <p className="muted small">The run recorded no input, so there is no original to show.</p>
  const original = originalOf(value)
  if (!original || (!original.body && !original.subject)) return <Readable plain value={value} order={order} />
  const { from, to, subject, date, body, rest } = original
  const files = Object.fromEntries(Object.entries(rest).filter(([, v]) => hasFiles(v)))
  const others = Object.fromEntries(Object.entries(rest).filter(([k]) => !(k in files)))
  return (
    <div className="col" style={{ gap: 'var(--s3)' }}>
      <div className="rv-mail">
        {subject && <b className="rv-subject op-wrap">{paint(subject)}</b>}
        {(from || to || date) && <span className="small muted op-wrap">{from && <>From {paint(from)}</>}{to && <>{from ? ', to ' : 'To '}{paint(to)}</>}{date && `, ${asDate(date)?.text ?? date}`}</span>}
      </div>
      {Object.keys(files).length > 0 && <Readable plain value={files} />}
      {body && <div className="rv-body" tabIndex={0} role="region" aria-label="Original text">{paint(body)}</div>}
      {Object.keys(others).length > 0 && <details><summary className="small">Other details ({Object.keys(others).length})</summary><Readable plain value={others} /></details>}
    </div>
  )
}
