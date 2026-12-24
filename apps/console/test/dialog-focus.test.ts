import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { takeFocusBack } from '../web/src/focus'

const source = (name: string) => readFileSync(new URL(`../web/src/${name}`, import.meta.url), 'utf8')

describe('focus in the two-step sign-in steps and in dialogs', () => {
  it('starts the set-up on the code field, and makes the recovery codes a place focus goes to', () => {
    expect(source('TwoFactorSetup.tsx')).toContain('<input type="text" autoFocus inputMode="numeric"')
    expect(source('TwoFactorSetup.tsx')).toMatch(/ref=\{here\} role="group" aria-label="Your recovery codes" tabIndex=\{-1\}/)
    expect(source('TwoFactorSetup.tsx')).toContain('here.current?.focus()')
  })

  it('gives a dialog the focus back when its content took it away, and never steals it', () => {
    const body = {}
    let focused = 0
    const dialog = { focus: () => void focused++ }
    takeFocusBack(dialog, body, body)
    takeFocusBack(dialog, null, body)
    takeFocusBack(dialog, {}, body)
    expect(focused).toBe(2)
  })
})
