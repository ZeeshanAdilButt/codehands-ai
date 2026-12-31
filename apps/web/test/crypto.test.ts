import * as node from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { Buffer as Small } from '../node/buffer.ts'
import * as small from '../node/crypto.ts'

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
const text = 'Größe 12, 日本, \u{1F600}'

describe('the browser version hashes and encrypts exactly as Node does', () => {
  it.each(['sha1', 'sha256', 'sha512'])('%s, plain and with a key', (name) => {
    for (const enc of ['hex', 'base64', 'base64url'] as const) {
      expect(small.createHash(name).update('a').update(text).digest(enc)).toBe(node.createHash(name).update('a').update(text).digest(enc))
      expect(small.createHmac(name, 'key').update(text).digest(enc)).toBe(node.createHmac(name, 'key').update(text).digest(enc))
    }
    expect(hex(small.createHash(name).update(new Uint8Array([1, 2, 255])).digest())).toBe(node.createHash(name).update(new Uint8Array([1, 2, 255])).digest('hex'))
  })
  it('refuses a hash it does not know', () => {
    expect(() => small.createHash('md5')).toThrow(/not supported/)
  })
  it('scrypt', async () => {
    const o = { N: 1024, r: 8, p: 2 }
    const want = node.scryptSync('a password', 'salt', 64, o).toString('hex')
    expect(hex(small.scryptSync('a password', 'salt', 64, o))).toBe(want)
    expect(await new Promise((ok) => small.scrypt('a password', 'salt', 64, o, (_e, k) => ok(hex(k))))).toBe(want)
    expect(hex(small.scryptSync('p', 's', 32))).toBe(node.scryptSync('p', 's', 32).toString('hex'))
  })

  const key = node.randomBytes(32)
  const iv = node.randomBytes(12)
  type Lib = Pick<typeof node, 'createCipheriv' | 'createDecipheriv'>
  const seal = (l: Lib, aad?: Buffer) => {
    const c = l.createCipheriv('aes-256-gcm', key, iv) as node.CipherGCM
    if (aad) c.setAAD(aad)
    return { data: Buffer.concat([c.update(text, 'utf8'), c.final()]), tag: Buffer.from(c.getAuthTag()) }
  }
  const unseal = (l: Lib, s: { data: Buffer; tag: Buffer }, aad?: Buffer) => {
    const d = l.createDecipheriv('aes-256-gcm', key, iv) as node.DecipherGCM
    if (aad) d.setAAD(aad)
    d.setAuthTag(s.tag)
    return Buffer.concat([d.update(s.data), d.final()]).toString('utf8')
  }
  const mine = small as unknown as Lib
  it('AES-256-GCM: each opens what the other sealed', () => {
    for (const aad of [undefined, Buffer.from('tenant/name')]) {
      expect(seal(mine, aad)).toEqual(seal(node, aad))
      expect(unseal(node, seal(mine, aad), aad)).toBe(text)
      expect(unseal(mine, seal(node, aad), aad)).toBe(text)
    }
  })
  it('AES-256-GCM: a changed text, tag or name does not open', () => {
    const s = seal(node, Buffer.from('a'))
    const flip = (b: Buffer) => Buffer.from(b.map((x, i) => (i === 0 ? x ^ 1 : x)))
    expect(() => unseal(mine, { ...s, data: flip(s.data) }, Buffer.from('a'))).toThrow(/authenticate/)
    expect(() => unseal(mine, { ...s, tag: flip(s.tag) }, Buffer.from('a'))).toThrow(/authenticate/)
    expect(() => unseal(mine, s, Buffer.from('b'))).toThrow(/authenticate/)
    expect(() => unseal(mine, { ...s, tag: s.tag.subarray(0, 4) }, Buffer.from('a'))).toThrow(/tag length/)
    expect(() => small.createCipheriv('aes-128-cbc', key, iv)).toThrow(/Unknown cipher/)
  })
  it('random values fill the whole length, and two equal values are equal', () => {
    const r = small.randomBytes(70_000)
    expect(r.length).toBe(70_000)
    expect(r.subarray(69_000).some((x) => x !== 0)).toBe(true)
    expect(small.timingSafeEqual(r, Small.from(r))).toBe(true)
    expect(small.timingSafeEqual(small.randomBytes(16), small.randomBytes(16))).toBe(false)
    expect(() => small.timingSafeEqual(r, r.subarray(1))).toThrow(RangeError)
  })
})
