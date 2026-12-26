/** The runs this one belongs to: the one whose box started it, and those its own boxes started. */
import { StatusPill, short, usd } from '../operate-ui'
import type { Span } from '../waterfall'
import type { Ctx } from './RunPanes'
import { useWorkflowNames } from '../workflow-names'

export interface Called { id: string; workflow: string; status: string; costUsd: number; nodeId: string | null; visit: number; waits: boolean; createdAt: string }

/** With `at`, only what one box started. */
export function RunCalls({ ctx, at }: { ctx: Ctx; at?: Span }) {
  const { nameOf } = useWorkflowNames()
  const { caller, called = [] } = ctx.run
  const mine = at ? called.filter((r) => r.nodeId === at.node && r.visit === (at.visit ?? 1)) : called
  if (!mine.length && (at || !caller)) return null
  return (
    <>
      {!at && caller && <p className="small">Started by <a href={`#/runs/${caller.id}`}>{nameOf(caller.workflow)}, run {short(caller.id)}</a>.</p>}
      {mine.length > 0 && (
        <ul className="rp-tries" aria-label="Runs it started">
          {mine.map((r) => (
            <li key={r.id} className="row">
              <a className="op-wrap" href={`#/runs/${r.id}`}>{nameOf(r.workflow)}, run {short(r.id)}</a>
              <StatusPill status={r.status} />
              <span className="small muted">{usd(r.costUsd)}{!at && r.nodeId ? `, from ${ctx.label(r.nodeId)}` : ''}{r.waits ? '' : ', not waited for'}</span>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
