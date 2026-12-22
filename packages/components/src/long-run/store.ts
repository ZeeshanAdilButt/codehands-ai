import type { Documents } from '@ap/ports'
import { renderHandoff } from './context.ts'
import type { Entry, LongRunState } from './types.ts'

const enc = new TextEncoder()
const dec = new TextDecoder()

/**
 * Where a long task keeps its written plan, its progress log and its checkpoints.
 * Everything a fresh agent needs to continue is in here, nothing is in anyone's memory.
 *
 *   state.json            the latest checkpoint (plan, steps, facts, usage, stop reason)
 *   checkpoints/0003.json one file per saved step, never rewritten
 *   progress.log          one JSON line per thing that happened, append only
 *   HANDOFF.md            the plan and the recent progress in words, rewritten at every checkpoint
 *   subagents/0001.json   everything a sub-agent saw and said (the parent only keeps its summary)
 */
export interface LongRunStore {
  readonly path: string
  load(): Promise<LongRunState | undefined>
  /** Saves the latest state. With `checkpoint`, also writes a numbered, permanent copy and refreshes HANDOFF.md. */
  save(state: LongRunState, o?: { checkpoint?: boolean }): Promise<void>
  append(entry: Entry): Promise<void>
  entries(): Promise<Entry[]>
  writeSubagent(n: number, transcript: unknown): Promise<void>
  readHandoff(): Promise<string | undefined>
}

abstract class BaseStore implements LongRunStore {
  constructor(readonly path: string) {}
  protected abstract read(key: string): Promise<string | undefined>
  protected abstract write(key: string, text: string): Promise<void>

  async load() {
    const t = await this.read('state.json')
    return t ? (JSON.parse(t) as LongRunState) : undefined
  }
  async save(state: LongRunState, o: { checkpoint?: boolean } = {}) {
    if (o.checkpoint) {
      state.checkpoint += 1
      await this.write(`checkpoints/${String(state.checkpoint).padStart(4, '0')}.json`, JSON.stringify(state, null, 2))
    }
    await this.write('state.json', JSON.stringify(state, null, 2))
    if (o.checkpoint) await this.write('HANDOFF.md', renderHandoff(state, await this.entries()))
  }
  async append(entry: Entry) {
    const old = (await this.read('progress.log')) ?? ''
    await this.write('progress.log', old + JSON.stringify(entry) + '\n')
  }
  async entries() {
    const t = (await this.read('progress.log')) ?? ''
    return t.split('\n').filter(Boolean).map((l) => JSON.parse(l) as Entry)
  }
  async writeSubagent(n: number, transcript: unknown) {
    await this.write(`subagents/${String(n).padStart(4, '0')}.json`, JSON.stringify(transcript, null, 2))
  }
  readHandoff() {
    return this.read('HANDOFF.md')
  }
}

/** Stored in the run's object storage, so it survives a restart. */
export class DocumentStore extends BaseStore {
  constructor(private docs: Documents, path: string) {
    super(path)
  }
  protected async read(key: string) {
    const d = await this.docs.get(`${this.path}/${key}`)
    return d ? dec.decode(d.data) : undefined
  }
  protected async write(key: string, text: string) {
    await this.docs.put(`${this.path}/${key}`, enc.encode(text), { contentType: key.endsWith('.json') ? 'application/json' : 'text/plain' })
  }
}

/** For replay and shadow runs: the same steps, nothing written outside the process. */
export class MemoryStore extends BaseStore {
  readonly files = new Map<string, string>()
  protected async read(key: string) {
    return this.files.get(key)
  }
  protected async write(key: string, text: string) {
    this.files.set(key, text)
  }
}
