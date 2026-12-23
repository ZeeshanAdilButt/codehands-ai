import { describe, expect, it } from 'vitest'
import { usageText } from '../web/src/usage.ts'

describe('what the build screen says a build used', () => {
  it('shows the tokens and the cost the provider reported', () => {
    expect(usageText({ usage: { tokensIn: 12345, tokensOut: 678, costUsd: 0.4211 } })).toBe('Cost: $0.42. Tokens: 12,345 in, 678 out.')
    expect(usageText({ usage: { costUsd: 0.0042 } })).toBe('Cost: $0.0042.')
    expect(usageText({ usage: { costUsd: 0 } })).toBe('Cost: $0.00.')
  })
  it('says the cost is unknown when it was not reported, also for builds saved before it was recorded', () => {
    expect(usageText({})).toBe('Cost: unknown, there is no figure from the AI provider.')
    expect(usageText({ usage: { tokensIn: 5, tokensOut: 6 } })).toBe('Cost: unknown, there is no figure from the AI provider. Tokens: 5 in, 6 out.')
  })
  it('does not pass off the cost of some attempts as the cost of the build', () => {
    expect(usageText({ usage: { tokensIn: 5, tokensOut: 6 }, attempts: [{ usage: { costUsd: 1 } }, { usage: {} }] })).toBe('Cost: unknown, not every attempt reported it. Tokens: 5 in, 6 out.')
  })
  it('says that the figure of Claude Code is an estimate on a subscription', () => {
    expect(usageText({ provider: 'claude-cli', usage: { costUsd: 1 } })).toBe("Cost: $1.00. This is Claude Code's own estimate; with a subscription sign-in you are not billed it.")
  })
})
