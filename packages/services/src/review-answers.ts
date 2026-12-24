import { workingValue, type DatabaseRoot, type HumanAnswer } from '@ap/ports'
import { can } from './accounts/roles.ts'
import type { AccountService } from './accounts/accounts.ts'
import type { AnswerOrigin, RunsService } from './runs.ts'

/**
 * Answering a review without being signed in (an email link, a Slack button). Whoever answers must be a named, active
 * member of the workspace, or of the agency, whose role may answer reviews, checked again at the moment of the answer:
 * such a channel never gives more than that person has in the console.
 */

export type Choice = 'approve' | 'change' | 'reject'
/** What a choice records: the Review box leaves by `approved` or `rejected`. */
export const DECISIONS: Record<Choice, string> = { approve: 'approved', change: 'approved', reject: 'rejected' }

export interface ReviewToAnswer {
  workspace: string
  workflow: string | null
  step: string
  question: string
  data: unknown
  /** More than one person has to approve: the answer is one vote, and the data cannot be changed. */
  need: number
  /** The buttons that fit this review. Empty when it asks for something these channels cannot give. */
  choices: Choice[]
}

/** The decisions a review takes from outside: those of its options that a button can give. */
export function choicesFor(options: string[], need = 1): Choice[] {
  return (Object.keys(DECISIONS) as Choice[]).filter((c) => (!options.length || options.includes(DECISIONS[c])) && (c !== 'change' || need === 1))
}

export type Refusal = 'not-member' | 'suspended' | 'answered' | 'voted' | 'closed' | 'gone' | 'test-run'

export class ReviewAnswers {
  constructor(private root: DatabaseRoot, private runs: RunsService, private accounts: AccountService, private executionKey?: Buffer) {}

  /** The roles with which this address may answer for this workspace now, or why it may not. */
  private async seats(tenantId: string, email: string) {
    const workspace = await this.accounts.workspace(tenantId)
    if (!workspace || workspace.status !== 'active') return { refused: 'suspended' as const }
    const who = email.trim().toLowerCase()
    const roles = (await this.accounts.members())
      .filter((m) => m.email.toLowerCase() === who && m.status === 'active' && (m.tenantId === null || m.tenantId === tenantId))
      .map((m) => m.role)
      .filter((role) => can(role, 'review.answer', { allowPrompts: workspace.allowPrompts }))
    return roles.length ? { roles, workspace: workspace.name } : { refused: 'not-member' as const }
  }

  /** Why this address may not answer for this workspace now, or nothing when it may. */
  async refusal(tenantId: string, email: string): Promise<Refusal | undefined> {
    return (await this.seats(tenantId, email)).refused
  }

  /** The review as it may be shown to this person, or why not. Changes nothing. */
  async open(tenantId: string, reviewId: string, email: string): Promise<{ review: ReviewToAnswer } | { refused: Refusal }> {
    const seats = await this.seats(tenantId, email)
    if (seats.refused) return { refused: seats.refused }
    const r = (await this.root.forTenant(tenantId).query(
      'select v.workflow, v.node_id, v.status, v.question, v.data, v.private_data, v.options, v.need, u.mode, exists (select 1 from review_votes x where x.review_id = v.id and x.voter = $2) as voted from reviews v join runs u on u.id = v.run_id where v.id = $1',
      [reviewId, email.trim().toLowerCase()],
    ))[0]
    if (!r) return { refused: 'gone' }
    // as in the console: client people are not shown test and draft runs
    if (r.mode !== 'live' && !seats.roles.some((role) => can(role, 'build.write'))) return { refused: 'test-run' }
    if (r.status !== 'asked') return { refused: r.status === 'answered' ? 'answered' : 'closed' }
    if (r.voted) return { refused: 'voted' }
    const choices = choicesFor((r.options ?? []) as string[], r.need)
    return { review: { workspace: seats.workspace, workflow: r.workflow, step: r.node_id, question: r.question ?? 'Review', data: workingValue([tenantId, reviewId, 'data'], r.data, r.private_data, this.executionKey), need: r.need as number, choices } }
  }

  /** The console's own call. The caller has checked `open` for `answer.by` just before, so that address is a member's. */
  answer(tenantId: string, reviewId: string, answer: HumanAnswer, origin: AnswerOrigin) {
    return this.runs.answerReview(tenantId, reviewId, answer, { ...origin, voter: answer.by })
  }

  /** Someone holding a good link or button who may not answer: written down with who and why. */
  async refused(tenantId: string, reviewId: string, actor: string, detail: { via: AnswerOrigin['via']; reason: string; slackUser?: string }) {
    await this.root.forTenant(tenantId).query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'review.answer_refused',$3,$4::jsonb)`, [tenantId, actor, reviewId, JSON.stringify(detail)])
  }
}
