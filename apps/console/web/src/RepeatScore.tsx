import { useGet } from './api'
import { Chip, LinkButton } from './ui'

interface Box { id: string; label: string; ran: number; same: number; variants: number; usesModel: boolean; differs: string[]; cause?: 'before' | 'outside' | 'model' | 'code' }
interface Score {
  enough: boolean
  runs: number
  runIds: string[]
  headline: string
  end?: { same: number; sameOutput: number; groups: { kind: string; runs: string[] }[] }
  path?: { same: number }
  boxes?: Box[]
  steady?: boolean
}

const WHY: Record<NonNullable<Box['cause']>, string> = {
  before: 'An earlier step gave it something else',
  outside: 'An outside system answered differently (expected)',
  model: 'The model answered differently',
  code: 'Its own code gave a different answer',
}

/**
 * The repeat score of a test: this run and the earlier test runs with the same input and deployment, compared box by box
 * from their records. It never starts a run; Run it again adds one.
 */
export function RepeatScore({ runId }: { runId: string }) {
  const s = useGet<Score>(`/api/runs/${runId}/repeat-score`)
  if (s.error || !s.data) return null
  const d = s.data
  if (!d.enough) return <p className="small muted" data-testid="repeat-score">{d.headline}</p>
  const differed = (d.boxes ?? []).filter((b) => b.variants > 1)
  return (
    <details className="col" data-testid="repeat-score" data-steady={d.steady} open={!d.steady}>
      <summary className="row" style={{ cursor: 'pointer', gap: 8 }}>
        <Chip status={d.steady ? 'success' : 'warning'}>{d.steady ? 'Repeatable' : 'Not repeatable'}</Chip>
        <span>Over the last {d.runs} tests with this input: {d.end?.same} of {d.runs} ended the same way</span>
      </summary>
      <p>{d.headline}</p>
      <div className="scroll-x" style={{ border: '1px solid var(--line)', borderRadius: 'var(--r1)' }}>
        <table aria-label="Step by step">
          <thead><tr><th>Step</th><th>Same answer</th><th>Why it differed</th><th>Fields that changed</th></tr></thead>
          <tbody>
            {(d.boxes ?? []).map((b) => (
              <tr key={b.id}>
                <td>{b.label}{b.usesModel ? <span className="small muted"> (uses a model)</span> : null}</td>
                <td>{b.same} of {b.ran}</td>
                <td>{b.cause ? <Chip status={b.cause === 'model' || b.cause === 'code' ? 'warning' : undefined}>{WHY[b.cause]}</Chip> : <span className="muted">Same every time</span>}</td>
                <td>{b.differs.length ? b.differs.map((f) => <code key={f} style={{ marginRight: 6 }}>{f}</code>) : <span className="muted">none</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {differed.some((b) => b.cause === 'model') && <p className="small muted">A step whose model answers differently can be made steadier: give its prompt clearer rules and an example of the answer.</p>}
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <span className="small muted">The runs compared:</span>
        {d.runIds.map((id, i) => <LinkButton key={id} size="sm" href={`#/runs/${id}`}>{i === d.runIds.length - 1 ? 'This test' : `Test ${i + 1}`}</LinkButton>)}
      </div>
    </details>
  )
}
