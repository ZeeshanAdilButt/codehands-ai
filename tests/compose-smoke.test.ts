import { readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createApp, createPlatform } from '@ap/control-api'

/**
 * The compose check itself needs Docker. This makes the same API calls, with the values the script uses, in process, so a
 * step that the API would refuse is found here and not in CI.
 */
const root = join(import.meta.dirname, '..')
const script = readFileSync(join(root, 'tools/compose-smoke.mjs'), 'utf8')

describe('tools/compose-smoke.mjs', () => {
  it('its first owner, workflow, run and approval are accepted by the API', async () => {
    const password = new Function('secret', `return ${/const ownerPassword = (.+)/.exec(script)![1]}`)(() => randomBytes(24).toString('hex')) as string
    const email = /'\/v1\/auth\/setup', \{ email: '([^']+)'/.exec(script)![1]
    const p = await createPlatform()
    try {
      const app = createApp(p, { setupToken: 'first' })
      let token: string | undefined
      const api = async (method: string, path: string, body?: unknown) => {
        const res = await app.request(path, { method, headers: { 'content-type': 'application/json', 'x-tenant-id': 'smoke', ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
        const out = (await res.json()) as any
        expect(res.ok, `${method} ${path}: ${JSON.stringify(out)}`).toBe(true)
        return out
      }
      token = (await api('POST', '/v1/auth/setup', { email, password, setupToken: 'first' })).token
      await api('POST', '/v1/workspaces', { id: 'smoke', name: 'Smoke' })
      const bundle = await api('POST', '/v1/workflows/smoke/bundles', { yaml: readFileSync(join(root, 'tools/compose-smoke.workflow.yaml'), 'utf8') })
      await api('POST', '/v1/workflows/smoke/labels', { label: 'live', bundleId: bundle.id })
      const { runId } = await api('POST', '/v1/workflows/smoke/runs', { input: { messageId: 'smoke-1', from: 'sender@example.test', subject: 'please check', body: 'smoke' } })
      await p.worker.drain()
      expect((await api('GET', `/v1/runs/${runId}`)).run.status).toBe('waiting')
      const review = (await api('GET', '/v1/reviews')).find((r: { runId: string }) => r.runId === runId)
      await api('POST', `/v1/reviews/${review.id}/answer`, { decision: 'approved' })
      await p.worker.drain()
      expect((await api('GET', `/v1/runs/${runId}`)).run.status).toBe('finished')
      token = undefined
      token = (await api('POST', '/v1/auth/login', { email, password })).token
      expect(token).toBeTruthy()
    } finally {
      await p.close()
    }
  })
})
