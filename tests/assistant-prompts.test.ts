/** The platform's prompts of the assistant box pass the check that every blueprint's prompts pass, so one can copy them. */
import { describe, expect, it } from 'vitest'
import { assistantPrompts } from '../packages/components/src/assistant/prompts.ts'

describe('the prompts of the assistant box', () => {
  it('each tell the model that what came in is data, in the words the check of blueprints looks for', () => {
    for (const [key, text] of Object.entries(assistantPrompts)) expect(text, key).toMatch(/\bis data\./)
  })
})
