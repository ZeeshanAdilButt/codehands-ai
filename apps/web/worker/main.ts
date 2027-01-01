import '../node/globals.ts'
import './context.ts'
import './repo.ts'
import { closeNetwork } from './net.ts'
import type { FromWorker, ToWorker } from './messages.ts'

closeNetwork()
// what the page's security policy stops is an error to be seen, also where a library would try something else in silence
addEventListener('securitypolicyviolation', (e) => console.error('stopped by the security policy', (e as SecurityPolicyViolationEvent).violatedDirective, (e as SecurityPolicyViolationEvent).blockedURI, (e as SecurityPolicyViolationEvent).sourceFile, (e as SecurityPolicyViolationEvent).lineNumber))
const say = (m: FromWorker, move: Transferable[] = []) => (postMessage as (m: unknown, t: Transferable[]) => void)(m, move)

// loaded after the lines above, which the server's code counts on
const started = import('./start.ts').then((m) => m.start({
  progress: (step) => say({ kind: 'progress', step }),
  error: (message, e) => (console.error(message, e), say({ kind: 'trouble', message })),
}))
started.then(() => say({ kind: 'ready' }), (e) => {
  console.error(e)
  say({ kind: 'failed', message: String((e as Error)?.message ?? e) })
})

addEventListener('unhandledrejection', (e) => console.error('nobody handled this', e.reason))

addEventListener('message', async ({ data }: MessageEvent<ToWorker>) => {
  const { id, url, ...init } = data
  try {
    const { answer } = await started
    const res = await answer(url, init)
    const body = await res.arrayBuffer()
    say({ kind: 'answer', id, status: res.status, headers: [...res.headers], body }, [body])
  } catch (e) {
    say({ kind: 'answer', id, status: 500, headers: [['content-type', 'application/json']], body: new TextEncoder().encode(JSON.stringify({ error: String((e as Error)?.message ?? e) })).buffer as ArrayBuffer })
  }
})
