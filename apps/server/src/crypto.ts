import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { config } from './config.ts'

// AES-256-GCM for OAuth tokens at rest. Format: v1.<iv>.<tag>.<ciphertext> (base64url).
const key = createHash('sha256').update(config.TOKEN_ENC_KEY).digest()

export function seal(plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key, iv)
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return ['v1', iv, c.getAuthTag(), ct].map(x => (typeof x === 'string' ? x : x.toString('base64url'))).join('.')
}

export function open(sealed: string): string {
  const [v, iv, tag, ct] = sealed.split('.')
  if (v !== 'v1' || !iv || !tag || !ct) throw new Error('bad sealed value')
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  d.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8')
}

export const token = (bytes = 32) => randomBytes(bytes).toString('base64url')
export const hashToken = (t: string) => createHash('sha256').update(t).digest('hex')

/** 6-digit pairing code, no leading zero ambiguity. */
export const pairCode = () => String(randomInt(100000, 1000000))

export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
