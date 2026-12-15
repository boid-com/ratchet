/**
 * Short-lived signed preview addresses (ruling 19): `<payload>.<signature>`, where the payload names the
 * project, the preview and the expiry, and the signature is an HMAC with a key that lives only in this
 * process. The preview origin trusts nothing else: no cookie, no header.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export interface PreviewGrant {
  project: string
  preview: string
  /** Expiry, seconds since the epoch. */
  exp: number
}

export interface Signer {
  sign(grant: PreviewGrant): string
  /** The grant, or null when the token is malformed, forged or expired. */
  verify(token: string, nowMs: number): PreviewGrant | null
}

export function createSigner(key: Buffer = randomBytes(32)): Signer {
  const mac = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url')
  return {
    sign(grant) {
      const payload = Buffer.from(JSON.stringify([grant.project, grant.preview, grant.exp])).toString('base64url')
      return `${payload}.${mac(payload)}`
    },
    verify(token, nowMs) {
      const [payload, signature, extra] = token.split('.')
      if (!payload || !signature || extra !== undefined) return null
      const expected = Buffer.from(mac(payload))
      const given = Buffer.from(signature)
      if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null
      let parsed: unknown
      try {
        parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
      } catch {
        return null
      }
      if (!Array.isArray(parsed) || parsed.length !== 3) return null
      const [project, preview, exp] = parsed as [unknown, unknown, unknown]
      if (typeof project !== 'string' || typeof preview !== 'string' || typeof exp !== 'number') return null
      if (exp * 1000 <= nowMs) return null
      return { project, preview, exp }
    },
  }
}
