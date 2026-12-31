import { gcm } from '@noble/ciphers/aes.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha1 } from '@noble/hashes/legacy.js'
import { scrypt as scryptOf, scryptAsync } from '@noble/hashes/scrypt.js'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { Buffer } from './buffer.ts'

/**
 * The part of `node:crypto` the server uses. It hashes and encrypts in the middle of ordinary functions, and the
 * browser's own crypto only answers later, so the work is done by @noble/hashes and @noble/ciphers (audited, plain
 * JavaScript). Random values come from the browser's own generator. test/crypto.test.ts holds every one of these against Node's.
 */
type Data = string | Uint8Array
const HASHES = { sha1, sha256, sha512 }
const hashOf = (name: string) => {
  const h = HASHES[name.toLowerCase().replace('-', '') as keyof typeof HASHES]
  if (!h) throw new Error(`Digest method not supported: ${name}`)
  return h
}
const bytes = (d: Data, enc?: BufferEncoding): Uint8Array => (typeof d === 'string' ? new Uint8Array(Buffer.from(d, enc ?? 'utf8')) : new Uint8Array(d.buffer, d.byteOffset, d.byteLength))

class Digest {
  constructor(private state: { update(d: Uint8Array): unknown; digest(): Uint8Array }) {}
  update(d: Data, enc?: BufferEncoding): this {
    this.state.update(bytes(d, enc))
    return this
  }
  digest(enc?: BufferEncoding): any {
    const out = Buffer.from(this.state.digest())
    return enc ? out.toString(enc) : out
  }
}
export const createHash = (name: string) => new Digest(hashOf(name).create())
export const createHmac = (name: string, key: Data) => new Digest(hmac.create(hashOf(name), bytes(key)))

export function randomBytes(n: number): Buffer {
  const out = Buffer.alloc(n)
  // one call may ask for 65536 bytes at most
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(out.subarray(i, i + 65536) as unknown as Uint8Array<ArrayBuffer>)
  return out
}
export const randomUUID = () => crypto.randomUUID()

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) throw new RangeError('Input buffers must have the same byte length')
  let diff = 0
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!
  return diff === 0
}

interface ScryptOptions { N?: number; r?: number; p?: number; cost?: number; blockSize?: number; parallelization?: number; maxmem?: number }
const settings = (dkLen: number, o: ScryptOptions = {}) => ({ N: o.N ?? o.cost ?? 16384, r: o.r ?? o.blockSize ?? 8, p: o.p ?? o.parallelization ?? 1, dkLen })
export const scryptSync = (password: Data, salt: Data, length: number, o?: ScryptOptions): Buffer => Buffer.from(scryptOf(bytes(password), bytes(salt), settings(length, o)))
export function scrypt(password: Data, salt: Data, length: number, a: ScryptOptions | ((e: Error | null, key: Buffer) => void), b?: (e: Error | null, key: Buffer) => void): void {
  const [o, done] = typeof a === 'function' ? [{}, a] : [a, b!]
  scryptAsync(bytes(password), bytes(salt), settings(length, o)).then((k) => done(null, Buffer.from(k)), (e) => done(e, undefined as never))
}

const TAG = 16
const nothing = () => Buffer.alloc(0)
const only = (name: string) => {
  if (name.toLowerCase() !== 'aes-256-gcm') throw new Error(`Unknown cipher: ${name}`)
}

/** AES-256-GCM. The whole text is worked on in `final`, which is when Node's tag is known too, so `update` gives nothing yet. */
class Gcm {
  private parts: Uint8Array[] = []
  private aad: Uint8Array | undefined
  protected tag: Uint8Array | undefined
  constructor(private key: Uint8Array, private iv: Uint8Array) {
    if (key.length !== 32) throw new RangeError('Invalid key length')
  }
  setAAD(d: Uint8Array): this {
    this.aad = Buffer.from(d)
    return this
  }
  protected take(d: Data, enc?: BufferEncoding): void {
    this.parts.push(Buffer.from(bytes(d, enc)))
  }
  protected all = () => new Uint8Array(Buffer.concat(this.parts))
  protected box = () => gcm(new Uint8Array(this.key), new Uint8Array(this.iv), this.aad ? new Uint8Array(this.aad) : undefined)
}
class Cipher extends Gcm {
  update(d: Data, enc?: BufferEncoding, out?: BufferEncoding): any {
    this.take(d, enc)
    return out ? '' : nothing()
  }
  final(out?: BufferEncoding): any {
    const sealed = this.box().encrypt(this.all())
    this.tag = sealed.slice(-TAG)
    const text = Buffer.from(sealed.slice(0, -TAG))
    return out ? text.toString(out) : text
  }
  getAuthTag(): Buffer {
    if (!this.tag) throw new Error('Unsupported state: the tag is known after final()')
    return Buffer.from(this.tag)
  }
}
class Decipher extends Gcm {
  setAuthTag(t: Uint8Array): this {
    if (t.length !== TAG) throw new TypeError(`Invalid authentication tag length: ${t.length}`)
    this.tag = Uint8Array.from(t)
    return this
  }
  update(d: Data, enc?: BufferEncoding, out?: BufferEncoding): any {
    this.take(d, enc)
    return out ? '' : nothing()
  }
  final(out?: BufferEncoding): any {
    if (!this.tag) throw new Error('Unsupported state or unable to authenticate data')
    let text: Buffer
    try {
      text = Buffer.from(this.box().decrypt(new Uint8Array(Buffer.concat([this.all(), this.tag]))))
    } catch {
      throw new Error('Unsupported state or unable to authenticate data')
    }
    return out ? text.toString(out) : text
  }
}
export function createCipheriv(name: string, key: Uint8Array, iv: Uint8Array): Cipher {
  only(name)
  return new Cipher(key, iv)
}
export function createDecipheriv(name: string, key: Uint8Array, iv: Uint8Array): Decipher {
  only(name)
  return new Decipher(key, iv)
}

export default { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual, scryptSync, scrypt, createCipheriv, createDecipheriv }
