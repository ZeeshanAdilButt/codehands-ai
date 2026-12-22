import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

// Only operational state uses this codec. Historical views and replay never decrypt it.
const ephemeral = randomBytes(32)
export function executionKey(configured = process.env.AP_EXECUTION_KEY) {
  if (!configured) return ephemeral
  if (!/^[a-f0-9]{64}$/i.test(configured)) throw new Error('AP_EXECUTION_KEY must contain 64 hexadecimal characters')
  return Buffer.from(configured, 'hex')
}

export function sealState(scope: string[], plain: string, key: Buffer = executionKey()) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(Buffer.from(JSON.stringify(scope)))
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return 'sealed1:' + Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64')
}

export function openState(scope: string[], value: string, key: Buffer = executionKey()) {
  if (!value.startsWith('sealed1:')) return value // legacy checkpoints
  const data = Buffer.from(value.slice(8), 'base64')
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12))
  cipher.setAAD(Buffer.from(JSON.stringify(scope)))
  cipher.setAuthTag(data.subarray(12, 28))
  return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8')
}
