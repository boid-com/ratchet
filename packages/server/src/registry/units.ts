/**
 * Ratchet's schedule units (`timer.mjs`): `ratchet-tick-<slug>.service` in the systemd user directory, with
 * drop-ins in `<unit>.d/*.conf` that may override `ExecStart` (the live run's does, to pick its release).
 * Read only; this module never runs `systemctl`.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface TickUnit {
  /** The unit file name, e.g. `ratchet-tick-shopping-basket-12ab34cd.service`. */
  unit: string
  slug: string
  repo: string | null
  stateDir: string | null
  /** The Ratchet entry point the unit runs (`…/bin/ratchet.mjs`). */
  entry: string | null
  workingDirectory: string | null
}

export const UNIT_PREFIX = 'ratchet-tick-'

/** Split a systemd command line into words: double and single quotes, backslash escapes. */
export function unitWords(line: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let started = false
  for (let i = 0; i < line.length; i++) {
    const char = line[i] as string
    if (char === '\\' && i + 1 < line.length) {
      current += line[++i]
      started = true
    } else if (quote !== null) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
      started = true
    } else if (/\s/.test(char)) {
      if (started) words.push(current)
      current = ''
      started = false
    } else {
      current += char
      started = true
    }
  }
  if (started) words.push(current)
  return words
}

/** The value after an option (`--repo X` or `--repo=X`). */
function optionValue(words: readonly string[], name: string): string | null {
  for (let i = 0; i < words.length; i++) {
    const word = words[i] as string
    if (word === name) return words[i + 1] ?? null
    if (word.startsWith(`${name}=`)) return word.slice(name.length + 1)
  }
  return null
}

/** Settings of a unit file and its drop-ins, later ones winning; an empty `ExecStart=` resets it. */
export function parseUnit(texts: readonly string[]): { execStart: string | null; workingDirectory: string | null } {
  let execStart: string | null = null
  let workingDirectory: string | null = null
  for (const text of texts) {
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      const match = /^(ExecStart|WorkingDirectory)=(.*)$/.exec(line)
      if (match === null) continue
      const value = (match[2] ?? '').trim()
      if (match[1] === 'ExecStart') execStart = value === '' ? null : value
      else workingDirectory = value === '' ? null : value
    }
  }
  return { execStart, workingDirectory }
}

/**
 * A systemd time span in seconds (`5s`, `60`, `1min 30s`, `2h`); null when it cannot be read.
 */
export function parseSeconds(span: string): number | null {
  const units: Record<string, number> = {
    us: 1e-6,
    ms: 1e-3,
    s: 1,
    sec: 1,
    second: 1,
    seconds: 1,
    m: 60,
    min: 60,
    minute: 60,
    minutes: 60,
    h: 3600,
    hr: 3600,
    hour: 3600,
    hours: 3600,
    d: 86400,
    day: 86400,
    days: 86400,
  }
  const text = span.trim()
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text)
  let total = 0
  let matched = false
  for (const part of text.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const factor = units[(part[2] ?? '').toLowerCase()]
    if (factor === undefined) return null
    total += Number(part[1]) * factor
    matched = true
  }
  return matched ? total : null
}

/** The interval of a tick timer (`OnUnitInactiveSec=`, else `OnActiveSec=`), in seconds; null when unknown. */
export function readTimerInterval(systemdDir: string, slug: string): number | null {
  let text: string
  try {
    text = readFileSync(join(systemdDir, `${UNIT_PREFIX}${slug}.timer`), 'utf8')
  } catch {
    return null
  }
  const value = (key: string) => [...text.matchAll(new RegExp(`^\\s*${key}=(.+)$`, 'gm'))].at(-1)?.[1] ?? null
  const span = value('OnUnitInactiveSec') ?? value('OnActiveSec')
  return span === null ? null : parseSeconds(span)
}

/** One tick unit with its drop-ins; null when the unit file cannot be read. */
export function readTickUnit(systemdDir: string, name: string): TickUnit | null {
  const texts: string[] = []
  try {
    texts.push(readFileSync(join(systemdDir, name), 'utf8'))
  } catch {
    return null
  }
  try {
    for (const dropIn of readdirSync(join(systemdDir, `${name}.d`))
      .filter((n) => n.endsWith('.conf'))
      .sort()) {
      try {
        texts.push(readFileSync(join(systemdDir, `${name}.d`, dropIn), 'utf8'))
      } catch {
        // An unreadable drop-in says nothing we can use.
      }
    }
  } catch {
    // No drop-in directory.
  }
  const { execStart, workingDirectory } = parseUnit(texts)
  const words = execStart === null ? [] : unitWords(execStart.replace(/^[-@:+!]+/, ''))
  return {
    unit: name,
    slug: name.slice(UNIT_PREFIX.length, -'.service'.length),
    repo: optionValue(words, '--repo') ?? workingDirectory,
    stateDir: optionValue(words, '--state'),
    entry: words.find((word) => word.endsWith('/bin/ratchet.mjs')) ?? null,
    workingDirectory,
  }
}

/**
 * Whether a tick timer is enabled: `systemctl --user enable` links it into `timers.target.wants/` of the same
 * directory. Null when the timer file itself does not exist. A file check only; `systemctl` is never run.
 */
export function timerEnabled(systemdDir: string, slug: string): boolean | null {
  const timer = `${UNIT_PREFIX}${slug}.timer`
  if (!existsSync(join(systemdDir, timer))) return null
  try {
    lstatSync(join(systemdDir, 'timers.target.wants', timer))
    return true
  } catch {
    return false
  }
}

/** Read the tick units in a systemd user directory. Unreadable files are skipped. */
export function readTickUnits(systemdDir: string): TickUnit[] {
  let names: string[]
  try {
    names = readdirSync(systemdDir)
  } catch {
    return []
  }
  return names
    .filter((n) => n.startsWith(UNIT_PREFIX) && n.endsWith('.service'))
    .sort()
    .flatMap((name) => readTickUnit(systemdDir, name) ?? [])
}
