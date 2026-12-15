/**
 * The router's pure half: route definitions, path patterns and matching. The reactive location lives in
 * `lib/nav/location.svelte.ts`; the route table in `routes.ts`. Routes follow RULINGS.md ruling 13.
 */
import type { Component } from 'svelte'

/** Props every routed view receives. */
export interface ViewProps {
  /** The `:name` segments of the matched path, decoded. */
  params: Record<string, string>
}

export type View = Component<ViewProps>

/** A project section; highlights its navigation item. */
export type Section = 'now' | 'work' | 'agents' | 'review' | 'steer' | 'activity' | 'settings'

export interface RouteDef {
  /** Literal segments and `:name` segments, e.g. `/p/:project/tasks/:task`. */
  path: string
  /** Words for the document title and for the not-found page's suggestions. */
  title: string
  /** The project section this route belongs to, if any. */
  section?: Section
  /** An eagerly bundled view (only the shell's entry views: Projects and Now). */
  component?: View
  /** A lazily loaded view; code-split into its own chunk. */
  load?: () => Promise<{ default: View }>
  /**
   * Path params that are a choice made inside the page (Review's version): changing one, or moving to a
   * route with the same view, stays on the same page (ruling 33, `samePage`).
   */
  choices?: readonly string[]
}

export interface Match {
  route: RouteDef
  params: Record<string, string>
}

interface Compiled {
  route: RouteDef
  segments: string[]
}

function splitPath(pathname: string): string[] {
  return pathname.split('/').filter((segment) => segment !== '')
}

/** Compile a route table once; `match` is then a scan over segment arrays. */
export function compileRoutes(routes: readonly RouteDef[]): (pathname: string) => Match | null {
  const compiled: Compiled[] = routes.map((route) => ({ route, segments: splitPath(route.path) }))
  return (pathname) => {
    const parts = splitPath(pathname)
    for (const { route, segments } of compiled) {
      if (segments.length !== parts.length) continue
      const params: Record<string, string> = {}
      let ok = true
      for (let i = 0; i < segments.length; i++) {
        const pattern = segments[i] as string
        const part = parts[i] as string
        if (pattern.startsWith(':')) {
          let value: string
          try {
            value = decodeURIComponent(part)
          } catch {
            ok = false
            break
          }
          params[pattern.slice(1)] = value
        } else if (pattern !== part) {
          ok = false
          break
        }
      }
      if (ok) return { route, params }
    }
    return null
  }
}

/**
 * Whether two matched paths are the same page (ruling 33): the same view with the same params, apart from
 * the choices made inside it. Moving within one page keeps the window where it is; another page starts at
 * the top.
 */
export function samePage(a: Match | null, b: Match | null): boolean {
  if (a === null || b === null) return false
  if ((a.route.load ?? a.route.component) !== (b.route.load ?? b.route.component)) return false
  const choices = new Set([...(a.route.choices ?? []), ...(b.route.choices ?? [])])
  const names = new Set([...Object.keys(a.params), ...Object.keys(b.params)])
  return [...names].every((name) => choices.has(name) || a.params[name] === b.params[name])
}

/** The project id in a path under `/p/:project/…`, else null. */
export function projectOf(pathname: string): string | null {
  const parts = splitPath(pathname)
  if (parts[0] !== 'p' || parts[1] === undefined) return null
  try {
    return decodeURIComponent(parts[1])
  } catch {
    return null
  }
}

/** Build a path from segments, encoding each one. */
export function pathOf(...segments: string[]): string {
  return `/${segments.map((segment) => encodeURIComponent(segment)).join('/')}`
}

/** The URL of a project section or page; carries `?at=` along so history mode survives navigation. */
export function projectHref(project: string, page: string, at?: string | null): string {
  const base = `${pathOf('p', project)}/${page}`
  return at ? `${base}?at=${encodeURIComponent(at)}` : base
}
