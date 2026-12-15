/**
 * The preview origin (ARCHITECTURE §9.3, RULINGS 19, TESTING §4.4): a second HTTP server, on its own port,
 * that serves only what the previews index registered, addressed by a short-lived signed token. Every
 * response is sandboxed by Content-Security-Policy, so agent-made HTML runs with an opaque origin, cannot
 * read the interface's cookies or call its API, and may be framed only by the interface. No cookie is read
 * or set here. Files stream in chunks with byte-range support (video seeking, phone playback).
 */
import { once } from 'node:events'
import { createReadStream, lstatSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import type { ReadonlyFiles } from '../../module.ts'
import { createIntegrityCheck } from './integrity.ts'
import { mediaOf } from './media.ts'
import type { Signer } from './token.ts'
import type { PreviewRecord } from './types.ts'

export interface ResolvedPreview {
  record: PreviewRecord
  /** The read-only file layer of the project, for `project-file` locators. */
  files: ReadonlyFiles
  /** For an `export` locator: the directory of the exported site, exported on first use. */
  siteDir?: () => Promise<string>
}

export interface PreviewServerOptions {
  host: string
  port: number
  signer: Signer
  resolve: (project: string, previewId: string) => Promise<ResolvedPreview | null>
  /** Origins allowed to frame a site preview (the interface's own), e.g. `http://127.0.0.1:8780`. */
  frameAncestors: () => readonly string[]
  now?: () => number
}

export interface PreviewServer {
  port: number
  /** The base address for a host name the browser used (`127.0.0.1`, a LAN name, …). */
  base(hostname: string): string
  close(): Promise<void>
}

const CHUNK = 256 * 1024

/** Policies: active content runs sandboxed and may reach only the preview origin; passive content runs nothing. */
function sitePolicy(ancestors: readonly string[]): string {
  return [
    'sandbox allow-scripts allow-forms allow-popups allow-modals',
    "default-src 'self' data: blob:",
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "connect-src 'self'",
    "form-action 'none'",
    "base-uri 'none'",
    `frame-ancestors ${ancestors.length ? ancestors.join(' ') : "'none'"}`,
  ].join('; ')
}
const PASSIVE_POLICY = "sandbox; default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'"

/**
 * A transparent 1 × 1 GIF at a fixed address, holding nothing of any project: the interface loads it to learn
 * whether this browser can reach the preview origin at all (a port not forwarded, blocked, or this server
 * down), and says so instead of showing blank previews.
 */
export const REACHABLE_PATH = '/reachable.gif'
const REACHABLE_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')

/** Parse a single `Range: bytes=a-b` header. Null when absent; 'invalid' when unsatisfiable. */
export function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null | 'invalid' {
  if (!header) return null
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!match || (match[1] === '' && match[2] === '')) return 'invalid'
  let start: number
  let end: number
  if (match[1] === '') {
    const suffix = Number(match[2])
    if (suffix === 0) return 'invalid'
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(match[1])
    end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1)
  }
  if (start > end || start >= size) return 'invalid'
  return { start, end }
}

/** A path of a site, decoded and checked: no "..", no empty or hidden traversal, no NUL or backslash. */
export function sitePath(rest: string): string[] | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rest)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const parts = decoded.split('/')
  if (parts.length === 0 || parts.at(-1) === '') parts[parts.length === 0 ? 0 : parts.length - 1] = 'index.html'
  for (const part of parts) if (part === '' || part === '.' || part === '..') return null
  return parts
}

/** A regular file under `dir` reached without any symlink, or null. */
function fileUnder(dir: string, parts: readonly string[]): { path: string; size: number } | null {
  let path = dir
  for (const [i, part] of parts.entries()) {
    path = join(path, part)
    let stat: ReturnType<typeof lstatSync>
    try {
      stat = lstatSync(path)
    } catch {
      return null
    }
    if (stat.isSymbolicLink()) return null
    if (i === parts.length - 1) return stat.isFile() ? { path, size: stat.size } : null
    if (!stat.isDirectory()) return null
  }
  return null
}

export async function startPreviewServer(options: PreviewServerOptions): Promise<PreviewServer> {
  const now = options.now ?? (() => Date.now())
  const intact = createIntegrityCheck()

  const fail = (res: ServerResponse, status: number, message: string) => {
    res.writeHead(status, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': PASSIVE_POLICY,
    })
    res.end(`${message}\n`)
  }

  async function send(
    req: IncomingMessage,
    res: ServerResponse,
    name: string,
    size: number,
    read: (start: number, end: number) => AsyncIterable<Buffer> | NodeJS.ReadableStream,
    site: boolean,
  ): Promise<void> {
    const media = mediaOf(name)
    const inline = media.inline && media.type !== 'application/pdf'
    const range = parseRange(req.headers.range, size)
    const headers: Record<string, string> = {
      'content-type': media.type,
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      // The interface embeds these from another port; Chromium treats two ports of one IP address as
      // cross-site for this header, so `same-site` would block a video. The address itself is the secret.
      'cross-origin-resource-policy': 'cross-origin',
      'cache-control': 'private, max-age=60',
      'accept-ranges': 'bytes',
      'content-security-policy': site || media.active ? sitePolicy(options.frameAncestors()) : PASSIVE_POLICY,
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${(name.split('/').at(-1) ?? 'preview').replace(/[^A-Za-z0-9._-]/g, '_')}"`,
    }
    if (range === 'invalid') {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}` })
      res.end()
      return
    }
    const start = range?.start ?? 0
    const end = range?.end ?? size - 1
    headers['content-length'] = String(Math.max(0, end - start + 1))
    if (range) headers['content-range'] = `bytes ${start}-${end}/${size}`
    res.writeHead(range ? 206 : 200, headers)
    if (req.method === 'HEAD' || size === 0) {
      res.end()
      return
    }
    const source = read(start, end)
    if ('pipe' in source) {
      // `pipeline`, not `pipe`: a read that fails (the file was replaced or may not be read) ends this
      // response instead of the process, and a reader who leaves does not leave the file open.
      await pipeline(source as NodeJS.ReadableStream, res).catch(() => res.destroy())
      return
    }
    for await (const chunk of source as AsyncIterable<Buffer>) {
      // Wait for room, or for the reader to leave (after which `drain` never comes).
      if (!res.write(chunk)) await Promise.race([once(res, 'drain'), once(res, 'close')]).catch(() => {})
      if (res.destroyed) return
    }
    res.end()
  }

  async function* chunks(files: ReadonlyFiles, path: string, start: number, end: number): AsyncIterable<Buffer> {
    for (let at = start; at <= end; at += CHUNK) {
      const chunk = await files.readRange(path, at, Math.min(end + 1, at + CHUNK))
      if (chunk === null || chunk.length === 0) return
      yield chunk
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Previews are read-only.')
    const url = new URL(req.url ?? '/', 'http://preview.invalid')
    if (url.pathname === REACHABLE_PATH) {
      res.writeHead(200, {
        'content-type': 'image/gif',
        'content-length': String(REACHABLE_GIF.length),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'cross-origin',
        'content-security-policy': PASSIVE_POLICY,
      })
      res.end(req.method === 'HEAD' ? undefined : REACHABLE_GIF)
      return
    }
    const match = /^\/v\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(?:\/(.*))?$/.exec(url.pathname)
    if (!match) return fail(res, 404, 'Not found.')
    const grant = options.signer.verify(match[1] as string, now())
    if (!grant)
      return fail(res, 403, 'This preview link has expired or is not valid. Open the preview again from Ratchet UI.')
    const resolved = await options.resolve(grant.project, grant.preview)
    if (!resolved) return fail(res, 404, 'This preview no longer exists.')
    const { record, files } = resolved
    const locator = record.locator
    if (locator.kind === 'project-file') {
      if (!(await intact(files, locator.path, locator.sha256, locator.bytes)))
        return fail(res, 404, 'This preview changed or is gone.')
      return send(
        req,
        res,
        record.preview.name ?? locator.path,
        locator.bytes,
        (s, e) => chunks(files, locator.path, s, e),
        false,
      )
    }
    if (locator.kind === 'file') {
      let stat: ReturnType<typeof lstatSync>
      try {
        stat = lstatSync(locator.path)
      } catch {
        return fail(res, 404, 'This preview is gone.')
      }
      if (stat.isSymbolicLink() || !stat.isFile()) return fail(res, 404, 'This preview is gone.')
      return send(
        req,
        res,
        locator.path,
        stat.size,
        (s, e) => createReadStream(locator.path, { start: s, end: e }),
        false,
      )
    }
    // A site: any file under its exported directory, never outside it.
    const parts = sitePath(match[2] ?? '')
    if (!parts || !resolved.siteDir) return fail(res, 404, 'Not found.')
    const dir = await resolved.siteDir()
    const file = fileUnder(dir, parts)
    if (!file) return fail(res, 404, 'Not found.')
    return send(req, res, file.path, file.size, (s, e) => createReadStream(file.path, { start: s, end: e }), true)
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) fail(res, 500, 'The preview could not be served.')
      else res.destroy()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, () => {
      server.off('error', reject)
      resolve()
    })
  })
  const port = (server.address() as AddressInfo).port
  return {
    port,
    base: (hostname) =>
      `http://${hostname.includes(':') && !hostname.startsWith('[') ? `[${hostname}]` : hostname}:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}
