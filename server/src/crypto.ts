import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto'

const SALT = 'cirrus-user-data-v1'

function keyFromSecret(secret: string): Buffer {
  return scryptSync(secret, SALT, 32)
}

/** Encrypt sensitive fields (Navidrome password, CF secrets) at rest. */
export function encrypt(plain: string, secret: string): string {
  if (!plain) return ''
  const key = keyFromSecret(secret)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`
}

export function decrypt(payload: string, secret: string): string {
  if (!payload) return ''
  if (!payload.startsWith('v1:')) return payload // legacy plain (migrate on next save)
  const [, ivB64, tagB64, dataB64] = payload.split(':')
  const key = keyFromSecret(secret)
  const iv = Buffer.from(ivB64, 'base64')
  const tag = Buffer.from(tagB64, 'base64')
  const data = Buffer.from(dataB64, 'base64')
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8')
}
