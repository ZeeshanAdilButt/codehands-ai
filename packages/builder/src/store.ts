import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { TOPIC_IDS, type InterviewState } from './interview.ts'

/** An interview saved before a topic existed gets that topic as "missing", so the checklist never has a hole. */
const withTopics = (s: InterviewState): InterviewState => {
  for (const t of TOPIC_IDS) if (!s.topics[t]) s.topics[t] = { status: 'missing' }
  return s
}

/** Interviews saved as one JSON file each, so the owner can stop and come back. */
export class InterviewStore {
  constructor(private dir: string) {
    mkdirSync(dir, { recursive: true })
  }
  private file(id: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('bad interview id')
    return join(this.dir, id + '.json')
  }
  save(s: InterviewState) {
    const f = this.file(s.id)
    writeFileSync(f + '.tmp', JSON.stringify(s, null, 2) + '\n')
    renameSync(f + '.tmp', f)
  }
  get(id: string): InterviewState | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined
    const f = this.file(id)
    return existsSync(f) ? withTopics(JSON.parse(readFileSync(f, 'utf8')) as InterviewState) : undefined
  }
  list(): InterviewState[] {
    return readdirSync(this.dir)
      .filter((n) => n.endsWith('.json'))
      .map((n) => withTopics(JSON.parse(readFileSync(join(this.dir, n), 'utf8')) as InterviewState))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
}
