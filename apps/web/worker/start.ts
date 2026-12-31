import { startTimers } from '@ap/control-api'
import { createConsoleContext, ensureFirstOwner } from '../../console/src/context.ts'
import { NEEDS_APP } from '../node/errors.ts'
import { REPO } from '../node/fs.ts'
import { keepFiles } from './keep-files.ts'
import { databaseParts, onStoreError, storeDatabase } from './pglite.ts'
import { requestsTo } from './requests.ts'
import { addSamples } from './samples.ts'

const notHere = (): never => {
  throw Object.assign(new Error(NEEDS_APP), { status: 409 })
}

/** Everything `apps/console/src/main.ts` starts, in one browser tab. */
export async function start(o: { progress: (step: string) => void; error: (what: string, e: unknown) => void }) {
  o.progress('Getting the database')
  const parts = databaseParts()
  const full = (e: unknown) => o.error('Your last changes could not be stored in this browser. It may be out of space.', e)
  const files = await keepFiles(full)
  await parts
  const c = await createConsoleContext({
    repoRoot: REPO,
    dataDir: '/data',
    clientsDir: '/data/clients',
    env: {},
    onProgress: o.progress,
    onlyProviders: ['anthropic', 'openai', 'deepseek'],
    modelFetch: (...a) => globalThis.fetch(...a),
    launcher: { openFolder: notHere, openClaude: notHere, openCodex: notHere, openEditor: notHere, installed: () => ({}) } as never,
  })
  const { email } = await ensureFirstOwner(c, { desktop: true })
  const owner = await c.p.accounts.userByEmail(email)
  onStoreError(full)
  await addSamples(c.p)
  // the keys first: a database that is stored without the key to its sealed values could not be read again
  const store = () => files.flush().then(storeDatabase)
  await store()
  c.p.worker.loop(300, 2)
  startTimers(c.p)
  const ask = requestsTo(c, async () => (await c.p.accounts.startSessionFor(owner!.id, 'browser', {})).token)
  return {
    async answer(url: string, init: Parameters<typeof ask>[1]) {
      const res = await ask(url, init)
      // what a person did is stored before they are told that it is done
      if (init.method !== 'GET' && init.method !== 'HEAD') await store().catch(full)
      return res
    },
  }
}
