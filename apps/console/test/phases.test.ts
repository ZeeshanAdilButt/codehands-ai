import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatApiProvider, ProviderError, ScriptedProvider } from '@ap/ai-providers'
import type { BuildRecord } from '@ap/builder'
import { ModelChoice, phaseProvider, readTotals, reviewRequest, usageFile } from '../src/phases.ts'

const roots: string[] = []
function scratch() {
  const root = mkdtempSync(join(tmpdir(), 'phase-test-'))
  roots.push(root)
  return root
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
const req = { system: 'test instructions', prompt: 'private test sentence' }

describe('model selection and usage', () => {
  it('routes two models on one provider independently and estimates only with both counts and rates', async () => {
    const file = usageFile(scratch(), 'one', 'orders')
    const models: string[] = []
    const base = new ChatApiProvider({
      id: 'openai', label: 'Test', keyName: 'TEST_KEY', defaultModel: 'original',
      configuration: async () => ({ apiKey: 'fixture', baseUrl: 'https://example.test' }),
      async generate(r) { models.push(r.model); return { text: 'ok', tokensIn: 1000, tokensOut: 200 } },
    }, () => undefined)
    const plan = phaseProvider(base, 'plan', { model: 'small', rates: { input: 1, output: 5 } }, file)
    const review = phaseProvider(base, 'review', { model: 'large' }, file)
    await plan.chat(req)
    await review.chat(req)
    await plan.chat(req)
    expect(models).toEqual(['small', 'large', 'small'])
    expect(base.sessionModel()).toBe('original')
    expect(readTotals(file)).toMatchObject([
      { phase: 'plan', calls: 2, tokensIn: 2000, tokensOut: 400, estimatedUsd: 0.004, unknownCalls: 0 },
      { phase: 'review', calls: 1, estimatedCalls: 0, unknownCalls: 1 },
    ])
    expect(readFileSync(file, 'utf8')).not.toMatch(/private test sentence|fixture|example.test/)
  })
  it('counts failed calls, prefers reported usage and isolates workspaces and projects', async () => {
    const root = scratch()
    const file = usageFile(root, 'one', 'orders')
    const base = new ScriptedProvider([])
    base.chat = async () => { throw new ProviderError('scripted', 'test failure', { costUsd: 0.03, tokensIn: 11 }) }
    const p = phaseProvider(base, 'analyze', { rates: { input: 1, output: 1 } }, file)
    await expect(p.chat(req)).rejects.toThrow('test failure')
    expect(readTotals(file)[0]).toMatchObject({ failed: 1, reportedUsd: 0.03, estimatedCalls: 0, missingTokens: 1 })
    expect(readTotals(usageFile(root, 'two', 'orders'))).toEqual([])
    expect(readTotals(usageFile(scratch(), 'one', 'orders'))).toEqual([])
    expect(ModelChoice.safeParse({ model: '--flag' }).success).toBe(false)
    expect(ModelChoice.safeParse({ rates: { input: -1, output: 0 } }).success).toBe(false)
  })
  it('limits the advisory review to allowed changes and check outcomes', () => {
    const build = { changes: [{ allowed: true, path: 'a.ts', diff: 'added a line' }, { allowed: false, diff: 'excluded' }],
      checks: [{ name: 'test', status: 'fail', detail: 'sensitive output' }] } as BuildRecord
    const request = reviewRequest(build)
    expect(request.prompt).toContain('added a line')
    expect(request.prompt).not.toMatch(/excluded|sensitive output/)
    build.changes[0].diff = 'x'.repeat(60_001)
    expect(() => reviewRequest(build)).toThrow(/large/)
    expect(() => reviewRequest({ ...build, changes: [] })).toThrow(/no allowed/)
  })
})
