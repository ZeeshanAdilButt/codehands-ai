import { createApp, type Env } from './app.ts'
import { removeOld } from './store.ts'

const app = createApp()

export default {
  fetch: app.fetch,
  /** Once a day: runs older than RETENTION_DAYS are removed. Without a good number nothing is. */
  async scheduled(_: unknown, env: Env): Promise<void> {
    const days = Number(env.RETENTION_DAYS)
    if (!(days >= 1)) return
    const removed = await removeOld(env.DB, Date.now() - days * 86_400_000)
    console.log(JSON.stringify({ event: 'retention.done', days, removed }))
  },
}
