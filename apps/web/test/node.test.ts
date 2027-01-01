import * as realPath from 'node:path'
import { describe, expect, it } from 'vitest'
import { AsyncLocalStorage } from '../node/async-hooks.ts'
import { Buffer as Small } from '../node/buffer.ts'
import * as fs from '../node/fs.ts'
import * as path from '../node/path.ts'

describe('the stand-ins for Node modules in the browser version', () => {
  it('path answers as Node does on Linux', () => {
    const paths = ['', '.', '/', 'a', '/a/', 'a//b/../c', '../a', '/../a', './a/./b/', '/data/clients/x.tar.gz', '.env', 'a/..']
    for (const p of paths) {
      for (const f of ['normalize', 'dirname', 'basename', 'extname', 'isAbsolute'] as const) expect([f, p, path[f](p)]).toEqual([f, p, realPath.posix[f](p)])
      for (const q of paths) {
        expect(path.join(p, q)).toBe(realPath.posix.join(p, q))
        expect(path.resolve('/w', p, q)).toBe(realPath.posix.resolve('/w', p, q))
        expect(path.relative(`/w/${p}`, `/w/${q}`)).toBe(realPath.posix.relative(`/w/${p}`, `/w/${q}`))
      }
    }
    expect(path.basename('a/b.ts', '.ts')).toBe('b')
  })

  it('a buffer reads and writes base64url', () => {
    const bytes = [251, 255, 190, 1]
    const s = Buffer.from(bytes).toString('base64url')
    expect(Small.from(bytes).toString('base64url')).toBe(s)
    expect([...Small.from(s, 'base64url')]).toEqual(bytes)
    expect(Small.isEncoding('base64url')).toBe(true)
  })

  it('files: writing needs the folder, a missing file says ENOENT, a removed folder is gone', () => {
    const dir = fs.mkdtempSync('/data/t-')
    expect(() => fs.writeFileSync(`${dir}/no/x.txt`, 'x')).toThrow(/ENOENT/)
    fs.mkdirSync(`${dir}/a/b`, { recursive: true })
    fs.writeFileSync(`${dir}/a/b/x.txt`, 'one')
    fs.appendFileSync(`${dir}/a/b/x.txt`, ' two')
    expect(fs.readFileSync(`${dir}/a/b/x.txt`, 'utf8')).toBe('one two')
    expect(() => fs.writeFileSync(`${dir}/a/b/x.txt`, '', { flag: 'wx' })).toThrow(/EEXIST/)
    expect(fs.readdirSync(`${dir}/a`, { withFileTypes: true }).map((e) => [e.name, e.isDirectory()])).toEqual([['b', true]])
    fs.renameSync(`${dir}/a`, `${dir}/c`)
    expect(fs.existsSync(`${dir}/a/b/x.txt`)).toBe(false)
    expect(fs.statSync(`${dir}/c/b/x.txt`).size).toBe(7)
    try {
      fs.readFileSync(`${dir}/gone`)
      expect.unreachable()
    } catch (e) {
      expect((e as NodeJS.ErrnoException).code).toBe('ENOENT')
    }
    fs.rmSync(dir, { recursive: true })
    expect(fs.existsSync(`${dir}/c/b/x.txt`)).toBe(false)
    expect(() => fs.rmSync(dir)).toThrow(/ENOENT/)
    fs.rmSync(dir, { force: true })
  })

  it('one place never carries the context of two workspaces', () => {
    const als = new AsyncLocalStorage<{ tenant: string }>()
    expect(als.run({ tenant: 'a' }, () => als.getStore())).toEqual({ tenant: 'a' })
    expect(als.run({ tenant: 'a' }, () => 1)).toBe(1)
    expect(() => als.run({ tenant: 'b' }, () => 1)).toThrow(/two different contexts/)
  })
})
