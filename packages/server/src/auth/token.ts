/**
 * The login token (ARCHITECTURE §9.1): 256 random bits, created on first start, kept in the data directory
 * with mode 0600. `ratchet-ui token` prints it. Comparisons are constant-time.
 *
 * The read-only token (`read-token`, ratchet-view stage 1b) is made the same way, in its own file, and only when
 * the `readToken` setting is on: it lets a program on this machine read a few routes and change nothing
 * (`auth/access.ts`). `ratchet-ui token --read` prints it.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const TOKEN_FILE = 'token'
export const READ_TOKEN_FILE = 'read-token'

/**
 * Inspect the open file, never a second lookup of its name. A malformed or
 * shared credential must be handled explicitly rather than silently rotated.
 */
function readToken(path: string): string {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants
  const fd = openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid())) {
      throw new Error('The login token must be a regular file owned exclusively by the server user.')
    }
    if (info.size > 128) throw new Error('Invalid login token file. Check it before starting the server.')
    const token = readFileSync(fd, 'utf8').trim()
    if (!/^[0-9a-f]{64}$/.test(token)) throw new Error('Invalid login token file. Check it before starting the server.')
    if ((info.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600)
    return token
  } finally {
    closeSync(fd)
  }
}

export function loadOrCreateToken(dataDir: string, file: string = TOKEN_FILE): string {
  if (file !== TOKEN_FILE && file !== READ_TOKEN_FILE) throw new Error('Unknown token file')
  const path = join(dataDir, file)
  try {
    return readToken(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const token = randomBytes(32).toString('hex')
  try {
    writeFileSync(path, `${token}\n`, { mode: 0o600, flag: 'wx' })
    return token
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    // Another starter won the create race. Never overwrite its credential.
    return readToken(path)
  }
}

/**
 * Whether `given` is the token, in time that does not depend on where they differ (both sides are hashed
 * first, so their lengths are equal too).
 */
export function tokenMatches(given: string, token: string): boolean {
  const a = createHash('sha256').update(given, 'utf8').digest()
  const b = createHash('sha256').update(token, 'utf8').digest()
  return timingSafeEqual(a, b)
}
