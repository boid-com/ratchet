/**
 * Session cookies (ARCHITECTURE §9.1): `<issued ms>.<HMAC-SHA256>` signed with a key derived from the token,
 * so a new token ends every session. `HttpOnly`, `SameSite=Strict`, `Path=/`, 30 days. Signing out ends the
 * session itself, not only the browser's copy: its cookie is remembered as ended until it would have expired
 * (lane Q, FU2: a copy taken before the sign-out still opened every page).
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export const SESSION_COOKIE = 'ratchet_ui_session'
export const SESSION_DAYS = 30

function sign(key: Buffer, issued: string): string {
  return createHmac('sha256', key).update(issued).digest('base64url')
}

/** Sessions that were signed out, each until the moment it would have expired anyway. */
export interface EndedSessions {
  has(value: string): boolean
  add(value: string, until: number): void
}

/** Kept in memory only (a server without a database: tests). */
export function endedInMemory(): EndedSessions {
  const ended = new Map<string, number>()
  return { has: (value) => ended.has(value), add: (value, until) => void ended.set(value, until) }
}

export interface Sessions {
  /** A new session cookie's value. */
  issue(now?: number): string
  /** Whether a cookie value is a session this server issued, that has not expired and was not signed out. */
  valid(value: string | undefined, now?: number): boolean
  /** End a session (signing out): its cookie is no session from now on, wherever a copy of it is. */
  end(value: string | undefined, now?: number): void
  /** The `Set-Cookie` header that starts a session, or ends it (`value` null). */
  header(value: string | null, secure?: boolean): string
}

export function createSessions(token: string, ended: EndedSessions = endedInMemory()): Sessions {
  const key = createHmac('sha256', token).update('ratchet-ui session key').digest()
  const maxAgeMs = SESSION_DAYS * 24 * 3600 * 1000
  /** When a cookie this server issued stops being a session, or null when it is none. */
  const expiry = (value: string | undefined, now: number): number | null => {
    if (typeof value !== 'string') return null
    const dot = value.indexOf('.')
    if (dot <= 0) return null
    const issued = value.slice(0, dot)
    if (!/^\d{1,15}$/.test(issued)) return null
    const expected = Buffer.from(sign(key, issued))
    const given = Buffer.from(value.slice(dot + 1))
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null
    const age = now - Number(issued)
    return age >= 0 && age < maxAgeMs ? Number(issued) + maxAgeMs : null
  }
  return {
    issue(now = Date.now()) {
      const issued = String(now)
      return `${issued}.${sign(key, issued)}`
    },
    valid(value, now = Date.now()) {
      return expiry(value, now) !== null && !ended.has(value as string)
    },
    end(value, now = Date.now()) {
      const until = expiry(value, now)
      if (until !== null) ended.add(value as string, until)
    },
    header(value, secure = false) {
      const common = `Path=/; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
      return value === null
        ? `${SESSION_COOKIE}=; ${common}; Max-Age=0`
        : `${SESSION_COOKIE}=${value}; ${common}; Max-Age=${SESSION_DAYS * 24 * 3600}`
    },
  }
}

/** The session cookie's value in a `Cookie` header. */
export function sessionFrom(cookieHeader: string | undefined): string | undefined {
  if (cookieHeader === undefined) return undefined
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === SESSION_COOKIE) return rest.join('=')
  }
  return undefined
}
