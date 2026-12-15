/**
 * What a preview file is, by its extension: the preview kind, the content type it is served with, and
 * whether it is active content (it can run script) and so needs the site sandbox. Anything not listed is
 * served as a download (ARCHITECTURE §9.3). Text (a log, JSON, CSV, Markdown) is a download too: the page
 * shows it masked, from the interface's own origin (`previews/:id/text`), and the file as written leaves
 * the preview origin only when the owner downloads it by name.
 */
import type { PreviewKind } from '@ratchet-ui/shared'

interface Media {
  kind: PreviewKind
  type: string
  /** Shown inline (images, media, PDF) rather than downloaded. */
  inline: boolean
  /** HTML, SVG, scripts and styles: only ever served from the preview origin, under the sandbox. */
  active: boolean
}

const TABLE: Readonly<Record<string, Media>> = {
  png: { kind: 'image', type: 'image/png', inline: true, active: false },
  jpg: { kind: 'image', type: 'image/jpeg', inline: true, active: false },
  jpeg: { kind: 'image', type: 'image/jpeg', inline: true, active: false },
  webp: { kind: 'image', type: 'image/webp', inline: true, active: false },
  gif: { kind: 'image', type: 'image/gif', inline: true, active: false },
  avif: { kind: 'image', type: 'image/avif', inline: true, active: false },
  svg: { kind: 'image', type: 'image/svg+xml', inline: true, active: true },
  mp4: { kind: 'video', type: 'video/mp4', inline: true, active: false },
  webm: { kind: 'video', type: 'video/webm', inline: true, active: false },
  ogv: { kind: 'video', type: 'video/ogg', inline: true, active: false },
  mov: { kind: 'video', type: 'video/quicktime', inline: true, active: false },
  wav: { kind: 'audio', type: 'audio/wav', inline: true, active: false },
  ogg: { kind: 'audio', type: 'audio/ogg', inline: true, active: false },
  mp3: { kind: 'audio', type: 'audio/mpeg', inline: true, active: false },
  m4a: { kind: 'audio', type: 'audio/mp4', inline: true, active: false },
  flac: { kind: 'audio', type: 'audio/flac', inline: true, active: false },
  pdf: { kind: 'document', type: 'application/pdf', inline: true, active: false },
  txt: { kind: 'text', type: 'text/plain; charset=utf-8', inline: false, active: false },
  md: { kind: 'text', type: 'text/plain; charset=utf-8', inline: false, active: false },
  log: { kind: 'text', type: 'text/plain; charset=utf-8', inline: false, active: false },
  json: { kind: 'text', type: 'text/plain; charset=utf-8', inline: false, active: false },
  csv: { kind: 'text', type: 'text/plain; charset=utf-8', inline: false, active: false },
  html: { kind: 'site', type: 'text/html; charset=utf-8', inline: true, active: true },
  htm: { kind: 'site', type: 'text/html; charset=utf-8', inline: true, active: true },
  css: { kind: 'other', type: 'text/css; charset=utf-8', inline: true, active: true },
  js: { kind: 'other', type: 'text/javascript; charset=utf-8', inline: true, active: true },
  mjs: { kind: 'other', type: 'text/javascript; charset=utf-8', inline: true, active: true },
  woff2: { kind: 'other', type: 'font/woff2', inline: true, active: false },
  ico: { kind: 'image', type: 'image/x-icon', inline: true, active: false },
  pck: { kind: 'build', type: 'application/octet-stream', inline: false, active: false },
  zip: { kind: 'build', type: 'application/zip', inline: false, active: false },
  gz: { kind: 'build', type: 'application/gzip', inline: false, active: false },
  tgz: { kind: 'build', type: 'application/gzip', inline: false, active: false },
  tar: { kind: 'build', type: 'application/x-tar', inline: false, active: false },
  apk: { kind: 'build', type: 'application/octet-stream', inline: false, active: false },
  dmg: { kind: 'build', type: 'application/octet-stream', inline: false, active: false },
  exe: { kind: 'build', type: 'application/octet-stream', inline: false, active: false },
  appimage: { kind: 'build', type: 'application/octet-stream', inline: false, active: false },
  wasm: { kind: 'build', type: 'application/wasm', inline: false, active: false },
}

const DOWNLOAD: Media = { kind: 'other', type: 'application/octet-stream', inline: false, active: false }

export function extensionOf(name: string): string {
  const base = name.split('/').at(-1) ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

export function mediaOf(name: string): Media {
  return TABLE[extensionOf(name)] ?? DOWNLOAD
}
