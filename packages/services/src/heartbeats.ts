import type { DatabaseRoot } from '@ap/ports'

export interface Heartbeat {
  name: string
  instance: string
  /** Seconds since the beat, by the database's own clock. */
  age: number
  detail: Record<string, unknown>
}

/**
 * Signs of life of the things that work by themselves: each timer, each worker and the backup job. A row per name and
 * process. Not workspace data, so it has no row level security and is read by the operator's checks only.
 */
export class HeartbeatService {
  constructor(private root: DatabaseRoot) {}

  async beat(name: string, instance: string, detail: Record<string, unknown> = {}): Promise<void> {
    await this.root.query(
      `insert into heartbeats (name, instance, at, detail) values ($1,$2,now(),$3::jsonb)
       on conflict (name, instance) do update set at = now(), detail = excluded.detail`,
      [name, instance, JSON.stringify(detail)],
    )
  }

  async ages(): Promise<Heartbeat[]> {
    const rows = await this.root.query('select name, instance, extract(epoch from now() - at) as age, detail from heartbeats order by name, instance')
    return rows.map((r) => ({ name: r.name as string, instance: r.instance as string, age: Number(r.age), detail: (r.detail ?? {}) as Record<string, unknown> }))
  }

  async remove(name: string, instance: string): Promise<void> {
    await this.root.query('delete from heartbeats where name = $1 and instance = $2', [name, instance])
  }

  /** Rows that replaced containers left behind. */
  async prune(): Promise<void> {
    await this.root.query(`delete from heartbeats where at < now() - interval '7 days'`)
  }
}
