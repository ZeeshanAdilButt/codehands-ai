import { LoadMore, usePaged } from '../paged'
import { DataTable, type Column } from '../ui'
import { Async, EmptyState, Section, ago, diffJson, exact, plural, type Leaf } from '../operate-ui'
import { QualityHead } from './QualityHead'
import { LearnFromCorrections } from './LearnFromCorrections'

// The server may send snake_case (as in the database) or camelCase, so we accept both.
interface Raw {
  id: string
  review_id?: string; reviewId?: string
  run_id?: string; runId?: string
  node_id?: string; nodeId?: string
  before?: unknown
  after?: unknown
  used_later?: boolean; usedLater?: boolean
  created_at?: string; createdAt?: string
}
interface Row { id: string; reviewId: string; runId: string; nodeId: string; before: unknown; after: unknown; usedLater: boolean; createdAt: string }

const norm = (r: Raw): Row => ({
  id: r.id,
  reviewId: r.review_id ?? r.reviewId ?? '',
  runId: r.run_id ?? r.runId ?? '',
  nodeId: r.node_id ?? r.nodeId ?? '',
  before: r.before,
  after: r.after,
  usedLater: Boolean(r.used_later ?? r.usedLater),
  createdAt: r.created_at ?? r.createdAt ?? '',
})

const word = (v: Leaf | undefined) => {
  const s = v === null || v === undefined || v === '' ? 'nothing' : String(v).replace(/\s+/g, ' ')
  return s.length > 90 ? s.slice(0, 90) + '...' : s
}

/** What a person changed, field by field. The correction may hold only the fields that were changed, so what it leaves out was not removed. */
function Changed({ r }: { r: Row }) {
  const moved = diffJson(r.before, r.after).filter((c) => c.kind === 'changed' || c.kind === 'added')
  // an entry left out of a list that the correction does hold was taken out
  const held = new Set(r.after && typeof r.after === 'object' ? Object.keys(r.after) : [])
  const out = [...new Set(diffJson(r.before, r.after).filter((c) => c.kind === 'removed' && c.path.includes('[') && held.has(c.path.split(/[.[]/)[0])).map((c) => c.path.replace(/\].*$/, ']')))]
  if (!moved.length && !out.length) return <span className="muted">No field changed</span>
  return (
    <span className="fb">
      {moved.slice(0, 2).map((c) => <span key={c.path}><b>{c.path === '(root)' ? 'Answer' : c.path}</b> {word(c.to)}{c.kind === 'changed' && <span className="muted">, was {word(c.from)}</span>}</span>)}
      {out.slice(0, 2).map((p) => <span key={p}><b>{p}</b> taken out</span>)}
      {moved.length > 2 && <span className="small muted">and {plural(moved.length - 2, 'more field')}</span>}
    </span>
  )
}

export function Feedback() {
  const feedback = usePaged<Raw>('/v1/feedback', (r) => r.createdAt ?? r.created_at ?? '', { every: 15000 })
  const rows = (feedback.rows ?? []).map(norm)
  const used = rows.filter((r) => r.usedLater).length

  const cols: Column<Row>[] = [
    { key: 'what', header: 'Change', primary: true, cell: (r) => <Changed r={r} /> },
    { key: 'step', header: 'Step', cell: (r) => <span className="nowrap">{r.nodeId}</span> },
    { key: 'used', header: 'Helped later', cell: (r) => (r.usedLater ? 'Yes' : <span className="muted">Not yet</span>) },
    { key: 'when', header: 'When', cell: (r) => <a className="nowrap" href={`#/runs/${r.runId}`} title={exact(r.createdAt)} aria-label={`The run of ${ago(r.createdAt)}`}>{ago(r.createdAt)}</a> },
  ]

  return (
    <>
      <QualityHead tab="feedback" says={feedback.rows && (rows.length ? `People corrected ${plural(rows.length, 'answer')}${feedback.more ? ' or more' : ''}. ${used} of them already helped a later run.` : 'Nobody has corrected an answer yet.')} />
      <LearnFromCorrections />
      <Section flush id="feedback" title="What people changed">
        <Async state={{ data: feedback.rows, error: feedback.error, reload: feedback.reload }} what="feedback" rows={4}>{() => rows.length === 0 ? (
          <EmptyState title="No corrections yet">When a person changes data in Review, the correction shows here.</EmptyState>
        ) : (
          <DataTable<Row> caption="Corrections" rows={rows} rowKey={(r) => r.id} columns={cols} />
        )}</Async>
        <LoadMore list={feedback} />
      </Section>
    </>
  )
}