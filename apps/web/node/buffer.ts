import { Buffer as Base } from 'buffer/index.js'

/** The `buffer` package does everything the server asks of Node's Buffer but one: it does not know the name `base64url`. */
const B = Base as unknown as BufferConstructor
const from = B.from.bind(B) as (...a: any[]) => Buffer
const toString = B.prototype.toString
const isEncoding = B.isEncoding.bind(B)
const byteLength = B.byteLength.bind(B)
const plain = (enc: unknown) => (typeof enc === 'string' && enc.toLowerCase() === 'base64url' ? 'base64' : enc)

// reading takes both alphabets already
B.from = ((v: any, enc?: any, length?: any) => from(v, plain(enc), length)) as typeof B.from
B.isEncoding = ((enc: string) => isEncoding(plain(enc) as string)) as typeof B.isEncoding
B.byteLength = ((v: any, enc?: any) => byteLength(v, plain(enc) as BufferEncoding)) as typeof B.byteLength
B.prototype.toString = function (this: Buffer, enc?: any, start?: number, end?: number) {
  if (plain(enc) === enc) return toString.call(this, enc, start, end)
  return toString.call(this, 'base64', start, end).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
} as typeof B.prototype.toString

export { B as Buffer }
export default { Buffer: B }
