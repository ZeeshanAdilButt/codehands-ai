import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Sealer } from '@ap/ports'

/**
 * Encrypts one value at a time, for secrets that live in the database (two-step sign-in keys). AES-256-GCM; `aad` ties
 * a sealed value to its owner, so a value copied to another row does not open.
 * The key comes from `passphrase` (AP_ACCOUNT_KEY on a server), else from `keyFile` on a single machine.
 * `seal` may make the key file, `open` never does.
 */
export function createSealer(o: { passphrase?: string; keyFile?: string } = {}): Sealer {
  const passphrase = o.passphrase && o.passphrase !== 'CHANGE' ? o.passphrase : undefined
  let derived: Buffer | undefined
  const key = (create: boolean): Buffer => {
    if (passphrase) return (derived ??= scryptSync(passphrase, 'codehands-account-secrets', 32))
    if (!o.keyFile) throw new Error('no key is set for account secrets (AP_ACCOUNT_KEY)')
    if (!existsSync(o.keyFile)) {
      if (!create) throw new Error('the key file for account secrets is missing')
      mkdirSync(dirname(o.keyFile), { recursive: true })
      try {
        writeFileSync(o.keyFile, randomBytes(32).toString('base64') + '\n', { mode: 0o600, flag: 'wx' })
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
    }
    return Buffer.from(readFileSync(o.keyFile, 'utf8').trim(), 'base64')
  }
  return {
    available: () => !!(passphrase || o.keyFile),
    seal(plain, aad) {
      const iv = randomBytes(12)
      const c = createCipheriv('aes-256-gcm', key(true), iv)
      c.setAAD(Buffer.from(aad))
      const data = Buffer.concat([c.update(plain, 'utf8'), c.final()])
      return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), data.toString('base64url')].join('.')
    },
    open(sealed, aad) {
      const [version, iv, tag, data] = sealed.split('.')
      if (version !== 'v1' || !data) throw new Error('not a sealed value')
      const d = createDecipheriv('aes-256-gcm', key(false), Buffer.from(iv, 'base64url'), { authTagLength: 16 })
      d.setAAD(Buffer.from(aad))
      d.setAuthTag(Buffer.from(tag, 'base64url'))
      return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8')
    },
  }
}
