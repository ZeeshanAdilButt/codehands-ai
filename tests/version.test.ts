import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemoryMailer } from '@ap/adapters'
import { APP_VERSION, createApp, createPlatform } from '@ap/control-api'

const root = join(import.meta.dirname, '..')
const version = (f: string) => JSON.parse(readFileSync(join(root, f), 'utf8')).version as string

describe('one version', () => {
  it('is in the root package.json, and the app, the API and the desktop app carry that number', async () => {
    const v = version('package.json')
    expect(v).toMatch(/^\d+\.\d+\.\d+$/)
    expect(APP_VERSION).toBe(v)
    expect(version('apps/desktop/package.json')).toBe(v)
    const p = await createPlatform({ accountCost: { N: 16, r: 8, p: 1 }, mailer: new MemoryMailer() })
    const app = createApp(p)
    const setup = await app.request('/v1/auth/setup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'o@example.test', password: 'correct horse battery' }) })
    const { token } = await setup.json()
    const me = await app.request('/v1/auth/me', { headers: { authorization: `Bearer ${token}` } })
    expect((await me.json()).version).toBe(v)
    // the health check anyone can reach does not say it
    expect(await (await app.request('/healthz')).json()).toEqual({ ok: true })
    await p.close()
  })
})

describe('release notes', () => {
  it('has a section for the current version with its way back, and says how to report a security problem', () => {
    const v = version('package.json')
    const log = readFileSync(join(root, 'CHANGELOG.md'), 'utf8')
    expect(log).toContain(`## [${v}]`)
    expect(log.split(`## [${v}]`)[1]!.split('\n## ')[0]).toContain('Rollback:')
    expect(readFileSync(join(root, 'SECURITY.md'), 'utf8')).toContain('Report a vulnerability')
  })
})
