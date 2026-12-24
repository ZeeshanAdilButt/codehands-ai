import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'yaml'

// The release workflow only runs on GitHub, so what must never change about it is checked here.
const root = join(import.meta.dirname, '..')
const read = (f: string) => readFileSync(join(root, '.github', 'workflows', f), 'utf8')
const text = read('release.yml')
const wf = parse(text) as any
const jobs = Object.entries<any>(wf.jobs)
const runs = (job: any) => (job.steps ?? []).map((s: any) => s.run ?? '').join('\n') as string

describe('release workflow', () => {
  it('runs on version tags and on nothing else', () => {
    expect(wf.on).toEqual({ push: { tags: ['v*.*.*'] } })
  })

  it('lets only the publish job write, after every other job passed and the owner approved', () => {
    expect(wf.permissions).toEqual({ contents: 'read' })
    for (const [name, job] of jobs) if (name !== 'publish') expect(JSON.stringify(job.permissions ?? {}), name).not.toContain('write')
    expect(wf.jobs.publish.environment).toBe('release')
    expect([...wf.jobs.publish.needs].sort()).toEqual(['checks', 'desktop', 'guard', 'image'])
  })

  it('runs the same checks as every change does', () => {
    expect(wf.jobs.checks.uses).toBe('./.github/workflows/ci.yml')
    expect((parse(read('ci.yml')) as any).on).toHaveProperty('workflow_call')
  })

  it('pins every action to a commit, stores no secrets and pushes no moving tag', () => {
    const uses = [...text.matchAll(/uses: ([^\s]+)/g)].map((m) => m[1]!).filter((u) => !u.startsWith('./'))
    expect(uses.length).toBeGreaterThan(5)
    for (const u of uses) expect(u).toMatch(/@[0-9a-f]{40}$/)
    expect(text).not.toContain('secrets.')
    expect(text).not.toContain(':latest')
    for (const [name, job] of jobs) expect(runs(job).includes('docker push'), name).toBe(name === 'publish')
    // the scanned image is the one pushed
    expect(runs(wf.jobs.publish)).not.toContain('docker build')
  })

  it('starts the packaged desktop app and drives it before the zip is made', () => {
    const steps = runs(wf.jobs.desktop)
    const at = ['pnpm desktop:package', 'pnpm desktop:verify', 'Compress-Archive'].map((s) => steps.indexOf(s))
    expect(at.every((i) => i >= 0)).toBe(true)
    expect(at).toEqual([...at].sort((a, b) => a - b))
  })

  it('keeps the tag name out of the script text', () => {
    for (const [, job] of jobs) expect(runs(job)).not.toContain('${{')
  })
})
