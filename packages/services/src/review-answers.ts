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
  /** The buttons that fit this review. Empty when it asks for something these channels cannot give. */
  choices: Choice[]
}

/** The decisions a review takes from outside: those of its options that a button can give. */
export function choicesFor(options: string[]): Choice[] {
  return (Object.keys(DECISIONS) as Choice[]).filter((c) => !options.length || options.includes(DECISIONS[c]))
}

export type Refusal = 'not-member' | 'suspended' | 'answered' | 'closed' | 'gone'

export class ReviewAnswers {
  constructor(private root: DatabaseRoot, private runs: RunsService, private accounts: AccountService, private executionKey?: Buffer) {}

  /** Why this address may not answer for this workspace now, or nothing when it may. */
  async refusal(tenantId: string, email: string): Promise<Refusal | undefined> {
    const workspace = await this.accounts.workspace(tenantId)
    if (!workspace || workspace.status !== 'active') return 'suspended'
    const who = email.trim().toLowerCase()
    const seats = (await this.accounts.members()).filter((m) => m.email.toLowerCase() === who && m.status === 'active' && (m.tenantId === null || m.tenantId === tenantId))
    return seats.some((m) => can(m.role, 'review.answer', { allowPrompts: workspace.allowPrompts })) ? undefined : 'not-member'
  }

  /** The review as it may be shown to this person, or why not. Changes nothing. */
  async open(tenantId: string, reviewId: string, email: string): Promise<{ review: ReviewToAnswer } | { refused: Refusal }> {
    const refused = await this.refusal(tenantId, email)
    if (refused) return { refused }
    const r = (await this.root.forTenant(tenantId).query('select workflow, node_id, status, question, data, private_data, options from reviews where id = $1', [reviewId]))[0]
    if (!r) return { refused: 'gone' }
    if (r.status !== 'asked') return { refused: r.status === 'answered' ? 'answered' : 'closed' }
    const choices = choicesFor((r.options ?? []) as string[])
    const workspace = (await this.accounts.workspace(tenantId))!.name
    return { review: { workspace, workflow: r.workflow, step: r.node_id, question: r.question ?? 'Review', data: workingValue([tenantId, reviewId, 'data'], r.data, r.private_data, this.executionKey), choices } }
  }

  /** The console's own call. The caller has checked `open` just before. */
  answer(tenantId: string, reviewId: string, answer: HumanAnswer, origin: AnswerOrigin) {
    return this.runs.answerReview(tenantId, reviewId, answer, origin)
  }

  /** Someone holding a good link or button who may not answer: written down with who and why. */
  async refused(tenantId: string, reviewId: string, actor: string, detail: { via: AnswerOrigin['via']; reason: string; slackUser?: string }) {
    await this.root.forTenant(tenantId).query(`insert into audit_log (tenant_id, actor, action, target, detail) values ($1,$2,'review.answer_refused',$3,$4::jsonb)`, [tenantId, actor, reviewId, JSON.stringify(detail)])
  }
}
