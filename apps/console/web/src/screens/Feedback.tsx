import { LoadMore, usePaged } from '../paged'
import { DataTable, PageHead, type Column } from '../ui'
import { Async, EmptyState, Section, Tag, ago, exact } from '../operate-ui'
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

const show = (v: unknown) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v)
  return s && s.length > 140 ? s.slice(0, 140) + '...' : s ?? ''
}

export function Feedback() {
  const feedback = usePaged<Raw>('/v1/feedback', (r) => r.createdAt ?? r.created_at ?? '', { every: 15000 })
  const rows = (feedback.rows ?? []).map(norm)
  const used = rows.filter((r) => r.usedLater).length

  const cols: Column<Row>[] = [
    { key: 'when', header: 'When', cell: (r) => <span className="small muted" title={exact(r.createdAt)}>{ago(r.createdAt)}</span> },
    { key: 'box', header: 'Box', primary: true, cell: (r) => <b>{r.nodeId}</b> },
    { key: 'before', header: 'Before', secondary: true, cell: (r) => <code className="small">{show(r.before)}</code> },
    { key: 'after', header: 'Corrected to', secondary: true, cell: (r) => <code className="small">{show(r.after)}</code> },
    { key: 'used', header: 'Used later', cell: (r) => <Tag tone={r.usedLater ? 'g' : undefined}>{r.usedLater ? 'Yes' : 'Not yet'}</Tag> },
    { key: 'run', header: 'Run', cell: (r) => <a href={`#/runs/${r.runId}`}>See the run</a> },
  ]

  return (
    <>
      <PageHead title="Feedback" sub="What people corrected in reviews and marked wrong, and what the system can learn from it." />
      <LearnFromCorrections />
      <Section flush id="feedback" title={`Corrections (${rows.length}${feedback.more ? '+' : ''})`} hint={rows.length ? `${used} of ${rows.length} already used later.` : undefined}>
        <Async state={{ data: feedback.rows, error: feedback.error, reload: feedback.reload }} what="feedback" rows={4}>{() => rows.length === 0 ? (
          <EmptyState title="No feedback yet">When a person changes data in the Review queue, the correction shows here.</EmptyState>
        ) : (
          <DataTable<Row> caption="Review feedback" rows={rows} rowKey={(r) => r.id} columns={cols} />
        )}</Async>
        <LoadMore list={feedback} />
      </Section>
    </>
  )
}