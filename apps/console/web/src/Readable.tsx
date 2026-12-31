/**
 * A recorded value as a person reads it: fields with labels, lists of like things as a table, dates, money, links and documents
 * as such, long text folded, hidden values named. The raw JSON is one click away. What each value is, is decided in `readable-value.ts`.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react'
import { Icon } from './icons'
import { Passages, isAnswer } from './Passages'
import { Code, CopyButton, ScrollTable } from './operate-ui'
import { MAX_DEPTH, MAX_FIELDS, MAX_ROWS, arranged, asDate, asFile, asLink, asMoney, columnsOf, currencyOf, fieldsOf, filterValue, headOf, inOrder, isEmpty, isLong, isNumeric, isObj, isShort, jsonParts, labelOf, leaves, parsedJson, splitHidden, summaryOf, type BoxFields, type FieldOrder, type Obj } from './readable-value'

/** What a hidden value was. The value itself is not on the page. */
const Hidden = ({ what }: { what: string }) => <span className="rd-hidden" title="Hidden when it was recorded. The real value is not shown here."><Icon name="lock" size={11} />{what} hidden</span>
/** A text with its hidden places named. */
export const HiddenText = ({ text }: { text: string }) => <>{splitHidden(text).map((p, i) => ('hidden' in p ? <Hidden key={i} what={p.hidden} /> : p.text))}</>

function LongText({ text }: { text: string }) {
  const [open, setOpen] = useState(false)
  if (!isLong(text)) return <span className="rd-text"><HiddenText text={text} /></span>
  return (
    <span className="rd-text">
      <HiddenText text={open ? text : `${headOf(text)} ...`} />
      <button type="button" className="sm quiet rd-more" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Show less' : `Show all ${text.length.toLocaleString()} characters`}</button>
    </span>
  )
}

function StringValue({ text, depth }: { text: string; depth: number }) {
  const inside = useMemo(() => parsedJson(text), [text])
  if (inside !== undefined && !isEmpty(inside)) return <Value value={inside} depth={depth} />
  const link = asLink(text)
  if (link) return <a className="op-wrap" href={link} target="_blank" rel="noreferrer noopener">{text}</a>
  const date = asDate(text)
  if (date) return <span title={date.exact}>{date.text}</span>
  return <LongText text={text} />
}

export type DocumentRef = { name: string; ref: string; type?: string }
/** Opens a document that is named in the data. Without one around it, only the name is shown. */
export const OpenDocument = createContext<((d: DocumentRef) => void) | undefined>(undefined)

function File({ file }: { file: DocumentRef }) {
  const open = useContext(OpenDocument)
  return <span className="rd-file"><Icon name="file" size={14} /><span className="op-wrap">{open && splitHidden(file.ref).every((x) => 'text' in x) ? <button type="button" className="linklike" title="Open the original" onClick={() => open(file)}><HiddenText text={file.name} /></button> : <HiddenText text={file.name} />}</span>{file.type && <span className="small muted">{file.type}</span>}</span>
}

/** A single value, without its label. */
function Value({ value, name = '', currency, depth }: { value: unknown; name?: string; currency?: string; depth: number }): ReactNode {
  if (isEmpty(value)) return <span className="muted">empty</span>
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  // a number is shown as it was written: an order number with commas in it would be another number
  if (typeof value === 'number') return <span className="op-num">{asMoney(name, value, currency) ?? String(value)}</span>
  if (typeof value === 'string') return <StringValue text={value} depth={depth} />
  const file = asFile(value)
  if (file) return <File file={file} />
  if (isAnswer(value)) return <Passages answer={value} />
  if (depth >= MAX_DEPTH) return <details><summary className="small muted">{summaryOf(value)}</summary><Code value={value} label="As JSON" max={240} /></details>
  return Array.isArray(value) ? <List list={value} currency={currency} depth={depth} /> : <Fields value={value as Obj} currency={currency} depth={depth} />
}

/** "Show 40 more": long lists and objects come in pieces. */
function More({ left, step, onMore }: { left: number; step: number; onMore: () => void }) {
  return left > 0 ? <button type="button" className="sm quiet rd-more" onClick={onMore}>Show {Math.min(left, step).toLocaleString()} more of {left.toLocaleString()}</button> : null
}

function Fields({ value, currency, depth }: { value: Obj; currency?: string; depth: number }) {
  const [n, setN] = useState(MAX_FIELDS)
  const own = currencyOf(value) ?? currency
  const all = fieldsOf(value)
  // many short fields stand in two columns where there is room, so that what follows them is still in sight
  const many = all.filter(([, v]) => isShort(v)).length > 5
  return (
    <>
      <dl className="rd-fields" data-many={many || undefined}>
        {all.slice(0, n).map(([k, v]) => {
          const block = !isEmpty(v) && typeof v === 'object' && !asFile(v)
          return <div key={k} data-block={block || undefined} data-short={isShort(v) || undefined}><dt title={k}>{labelOf(k)}</dt><dd><Value value={v} name={k} currency={own} depth={depth + 1} /></dd></div>
        })}
      </dl>
      <More left={all.length - n} step={MAX_FIELDS} onMore={() => setN(n + MAX_FIELDS)} />
    </>
  )
}

/** While a person searches, nothing that matches may be folded away. */
const Searching = createContext(false)
/** From this many values an item of a list folds, all but the first. */
const FOLD_FROM = 12

function List({ list, currency, depth }: { list: unknown[]; currency?: string; depth: number }) {
  const [n, setN] = useState(MAX_ROWS)
  const searching = useContext(Searching)
  const columns = useMemo(() => columnsOf(list), [list])
  const more = <More left={list.length - n} step={MAX_ROWS} onMore={() => setN(n + MAX_ROWS)} />
  if (columns) {
    const rows = list as Obj[]
    const right = new Set(columns.filter((c) => c !== 'item' && isNumeric(rows, c)))
    return (
      <>
        <ScrollTable label={`Table with ${list.length} rows`}>
          <table className="op-table rd-table">
            <thead><tr>{columns.map((c) => <th key={c} scope="col" title={c} className={right.has(c) ? 'r' : undefined}>{labelOf(c)}</th>)}</tr></thead>
            <tbody>{rows.slice(0, n).map((r, i) => <tr key={i}>{columns.map((c) => <td key={c} className={right.has(c) ? 'r' : undefined}>{c in r ? <Value value={r[c]} name={c} currency={currencyOf(r) ?? currency} depth={depth + 1} /> : null}</td>)}</tr>)}</tbody>
          </table>
        </ScrollTable>
        {more}
      </>
    )
  }
  const short = list.every((x) => x === null || typeof x !== 'object' || asFile(x))
  return (
    <>
      <ol className={short ? 'rd-list' : 'rd-list rd-items'}>{list.slice(0, n).map((x, i) => {
        const item = <Value value={x} currency={currency} depth={depth + 1} />
        return <li key={i}>{!short && list.length > 1 && leaves(x, FOLD_FROM) >= FOLD_FROM ? <details key={String(searching)} open={i === 0 || searching}><summary>{i + 1} of {list.length.toLocaleString()}</summary>{item}</details> : item}</li>
      })}</ol>
      {more}
    </>
  )
}

const asJson = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2) ?? '')

/** The boxes of the workflow the data comes from: their names and the order of their fields. */
export const DataBoxes = createContext<BoxFields | undefined>(undefined)

/** Single values from which a search in the data is worth its place. */
const SEARCH_FROM = 15

/**
 * `title` names the value ("Input"), `none` is said when there is no value. `order` is the order of its fields in the contract.
 * `plain` leaves the bar with search, JSON and copy out, for a value inside another view. JSON shows the value as it is stored.
 */
export function Readable({ value, title, none = 'Nothing was recorded.', plain, order }: { value: unknown; title?: string; none?: ReactNode; plain?: boolean; order?: FieldOrder }) {
  const boxes = useContext(DataBoxes)
  const [json, setJson] = useState(false)
  const [words, setWords] = useState<string>()
  const missing = value === null || value === undefined
  const read = useMemo(() => arranged(inOrder(value, order), boxes), [value, order, boxes])
  const big = useMemo(() => leaves(read, SEARCH_FROM) >= SEARCH_FROM, [read])
  const shown = useMemo(() => (words ? filterValue(read, words) : read), [read, words])
  if (plain) return missing ? <span className="muted">{none}</span> : <div className="rd"><Value value={read} depth={0} /></div>
  return (
    <section className="rd" aria-label={title}>
      <header className="rd-head">
        {title && <h3>{title}</h3>}
        {!missing && (
          <span className="rd-tools">
            {big && !json && <button type="button" className="sm quiet" aria-expanded={words !== undefined} onClick={() => setWords(words === undefined ? '' : undefined)}>Search</button>}
            <button type="button" className="sm quiet" aria-pressed={json} onClick={() => setJson(!json)}>{json ? 'Fields' : 'JSON'}</button>
            <CopyButton text={asJson(value)} />
          </span>
        )}
      </header>
      {words !== undefined && !json && <input className="rd-search" type="search" autoFocus value={words} onChange={(e) => setWords(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && setWords(undefined)} aria-label={`Search in ${title ? title.toLowerCase() : 'this data'}`} />}
      {missing ? <p className="muted">{none}</p> : json ? <pre className="rd-json" tabIndex={0} aria-label={`${title ?? 'Data'} as JSON`}>{asJson(value)}</pre>
        : shown === undefined ? <p className="muted">Nothing matches "{words}".</p>
          : <Searching.Provider value={!!words}><Value key={words} value={shown} depth={0} /></Searching.Provider>}
    </section>
  )
}

/**
 * Something that was said to a model or by it, with the name of who said it. Data inside the text is shown as fields; the exact
 * text, character by character, is one click away.
 */
export function Said({ who, text, order, children }: { who: string; text: unknown; order?: FieldOrder; children?: ReactNode }) {
  const boxes = useContext(DataBoxes)
  const [exact, setExact] = useState(false)
  const parts = useMemo(() => (typeof text === 'string' ? jsonParts(text) : undefined), [text])
  const data = !parts || parts.some((p) => 'json' in p)
  return (
    <section className="rp-say">
      <header className="rd-head"><h3>{who}</h3><span className="rd-tools">{data && <button type="button" className="sm quiet" aria-pressed={exact} onClick={() => setExact(!exact)}>{exact ? 'Readable' : 'Exact text'}</button>}<CopyButton text={asJson(text)} /></span></header>
      {exact ? <pre className="rd-json" tabIndex={0} aria-label={`${who}, exact text`}>{asJson(text)}</pre>
        : parts ? <div className="rd">{parts.map((p, i) => ('text' in p ? <LongText key={i} text={p.text} /> : <Value key={i} value={arranged(p.json, boxes)} depth={0} />))}</div>
          : <Readable plain value={text} order={order} />}
      {children}
    </section>
  )
}
