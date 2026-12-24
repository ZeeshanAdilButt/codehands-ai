import { createHmac, randomBytes } from 'node:crypto'
import { safeEqual } from './tokens.ts'

/**
 * Time-based one-time codes (RFC 6238) as every authenticator app makes them: HMAC-SHA1, 6 digits, 30 seconds.
 * Recovery codes are here too: they are typed into the same field.
 */
export const TOTP_STEP_SECONDS = 30
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

export function base32Encode(data: Buffer): string {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of data) {
    value = ((value << 8) | byte) & 0xfff
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits) out += ALPHABET[(value << (5 - bits)) & 31]
  return out
}

export function base32Decode(text: string): Buffer {
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const ch of text.replace(/[\s=]/g, '').toUpperCase()) {
    const n = ALPHABET.indexOf(ch)
    if (n < 0) throw new Error('not a base32 text')
    value = ((value << 5) | n) & 0xfff
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

export const newTotpSecret = (): string => base32Encode(randomBytes(20))

export function totp(secret: Buffer, step: number, digits = 6): string {
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', secret).update(counter).digest()
  const at = mac[mac.length - 1] & 15
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 10 ** digits).padStart(digits, '0')
}

/** The step this code belongs to, from one before now to one after (clocks differ a little), or undefined. */
export function matchStep(secret: Buffer, code: string, nowMs: number): number | undefined {
  const now = Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS)
  let found: number | undefined
  for (const step of [now - 1, now, now + 1]) if (safeEqual(totp(secret, step), code)) found = step
  return found
}

/** Ten codes of 80 bits each, shown once as `xxxx-xxxx-xxxx-xxxx`. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: 10 }, () => base32Encode(randomBytes(10)).toLowerCase().match(/.{4}/g)!.join('-'))
}

export const normaliseRecovery = (code: string): string => code.replace(/[\s-]/g, '').toLowerCase()
