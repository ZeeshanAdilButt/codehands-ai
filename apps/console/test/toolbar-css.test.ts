import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

describe('a filter bar that is also a card', () => {
  it('stays a row: the card style loads later and would stack it into a tall empty box', () => {
    const css = readFileSync(new URL('../web/src/operate.css', import.meta.url), 'utf8')
    // two classes beat the one class of `.card`, whatever order the files load in
    expect(css).toMatch(/\.card\.op-toolbar\s*\{[^}]*flex-direction:\s*row/)
  })
})
