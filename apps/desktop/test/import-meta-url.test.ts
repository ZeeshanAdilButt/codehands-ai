import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error a build script in plain JavaScript
import { rewriteImportMetaUrl } from '../scripts/import-meta-url.mjs'

const loader = join(import.meta.dirname, '..', '..', '..', 'packages', 'builder', 'src', 'component-loader.ts')

describe('the packaged server bundle', () => {
  it('rewrites where a file reads its own address', () => {
    expect(rewriteImportMetaUrl("new URL('./x', import.meta.url)", '(HERE)')).toBe("new URL('./x', (HERE))")
  })

  it('leaves the quoted name that the box bundler defines, or no box loads in the app', () => {
    const text = readFileSync(loader, 'utf8')
    expect(text).toContain("'import.meta.url':")
    expect(rewriteImportMetaUrl(text, '(HERE)')).toContain("'import.meta.url':")
  })
})
