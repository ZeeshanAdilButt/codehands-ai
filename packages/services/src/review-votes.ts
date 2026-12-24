import type { Database } from '@ap/ports'

const iso = (d: unknown) => (d ? new Date(d as any).toISOString() : null)

export interface Vote { by: string; decision: string; at: string }

/** Who has answered so far, for the reviews among these that need more than one person. */
export async function votesFor(db: Database, reviews: { id?: string; need?: number }[]): Promise<Map<string, Vote[]>> {
  const ids = reviews.filter((r) => (r.need ?? 1) > 1).map((r) => r.id as string)
  const out = new Map<string, Vote[]>()
  if (!ids.length) return out
  for (const v of await db.query('select review_id, voter, decision, created_at from review_votes where review_id = any($1::text[]) order by created_at, voter', [ids])) {
    out.set(v.review_id, [...(out.get(v.review_id) ?? []), { by: v.voter, decision: v.decision, at: iso(v.created_at)! }])
  }
  return out
}

/** A review's deadline, who is asked as well since it passed once, how many have to approve and who did. */
export const reviewTerms = (r: Record<string, any>, votes: Map<string, Vote[]>) => ({
  dueAt: iso(r.due_at),
  alsoWith: (r.escalated_at ? (r.escalate_to ?? null) : null) as string | null,
  need: (r.need ?? 1) as number,
  votes: votes.get(r.id) ?? [],
})
