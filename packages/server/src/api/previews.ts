/**
 * REST routes of previews (ARCHITECTURE §11, §15): the list of a project's previews, a short-lived address
 * for one on the preview origin, and the registered folders. Thin: the work is in `review/previews/`.
 */
import {
  ERROR_STATUS,
  errorBody,
  type PreviewExcerpt,
  PreviewFolderCreateSchema,
  type PreviewList,
  type PreviewText,
} from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import * as v from 'valibot'
import type { ReadonlyFiles } from '../module.ts'
import { readExcerpt, readShownText } from '../review/previews/excerpt.ts'
import type { PreviewIndex } from '../review/previews/index.ts'
import { createIntegrityCheck } from '../review/previews/integrity.ts'
import { FolderError } from '../review/previews/sources/folders.ts'

export interface PreviewRoutesOptions {
  /** The previews index of a project (built on first use), or null when the project is unknown. */
  lookup: (projectId: string) => Promise<{
    index: PreviewIndex
    refresh: () => Promise<void>
    forbidden: readonly string[]
    /** The project's read-only file layer, for the first lines of a text preview. */
    files: ReadonlyFiles
  } | null>
  /** A signed address for a preview, for the host name the browser used; null when previews are not served. */
  access: (
    projectId: string,
    previewId: string,
    hostname: string,
    origin: string,
  ) => { url: string; expiresAt: string } | null
  now: () => Date
  /** Whether the project is known (its previews may still be off: then its list is empty, not missing). */
  exists?: (projectId: string) => boolean
}

export const notFound = (c: Context, what: string) =>
  c.json(errorBody('not_found', what), ERROR_STATUS.not_found as 404)

/** State-changing requests carry the custom header and a JSON body (ARCHITECTURE §9.1). */
export function guarded(c: Context, json: boolean): Response | null {
  if (c.req.header('x-ratchet-ui') !== '1') return c.json(errorBody('forbidden', 'missing X-Ratchet-UI header'), 403)
  if (json && !(c.req.header('content-type') ?? '').includes('application/json')) {
    return c.json(errorBody('invalid', 'expected a JSON body'), 400)
  }
  return null
}

export function previewRoutes(api: Hono, options: PreviewRoutesOptions): void {
  const intact = createIntegrityCheck()

  api.get('/projects/:p/previews', async (c) => {
    const found = await options.lookup(c.req.param('p'))
    if (!found && options.exists?.(c.req.param('p'))) return c.json({ previews: [] } satisfies PreviewList)
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    const commit = c.req.query('commit')
    const task = c.req.query('task')
    const previews = found.index
      .list()
      .map((r) => r.preview)
      .filter((p) => (commit ? p.commit === commit : true) && (task ? p.taskId === task : true))
    const body: PreviewList = { previews }
    return c.json(body)
  })

  api.get('/projects/:p/previews/folders', async (c) => {
    const found = await options.lookup(c.req.param('p'))
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    return c.json({ folders: found.index.folders.list() })
  })

  api.post('/projects/:p/previews/folders', async (c) => {
    const refused = guarded(c, true)
    if (refused) return refused
    const found = await options.lookup(c.req.param('p'))
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    const parsed = v.safeParse(PreviewFolderCreateSchema, await c.req.json().catch(() => null))
    if (!parsed.success) {
      return c.json(
        errorBody('invalid', parsed.issues.map((i) => `${v.getDotPath(i) ?? 'body'}: ${i.message}`).join('; ')),
        400,
      )
    }
    try {
      const folder = found.index.folders.add(
        { ...parsed.output, task: parsed.output.task ?? null, attempt: parsed.output.attempt ?? null },
        found.forbidden,
        options.now(),
      )
      await found.refresh()
      return c.json(folder, 201)
    } catch (error) {
      if (error instanceof FolderError) return c.json(errorBody('invalid', error.message), 400)
      throw error
    }
  })

  api.delete('/projects/:p/previews/folders/:id', async (c) => {
    const refused = guarded(c, false)
    if (refused) return refused
    const found = await options.lookup(c.req.param('p'))
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    if (!found.index.folders.remove(c.req.param('id'))) return notFound(c, 'no such folder')
    await found.refresh()
    return c.body(null, 204)
  })

  // The first lines of a text preview, for its tile: read on this origin as text, masked, never as a page.
  api.get('/projects/:p/previews/:id/excerpt', async (c) => {
    const found = await options.lookup(c.req.param('p'))
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    const record = found.index.get(c.req.param('id'))
    if (!record) return notFound(c, 'no such preview')
    if (record.preview.kind !== 'text') return c.json(errorBody('invalid', 'only a text preview has first lines'), 400)
    const excerpt = await readExcerpt(record, found.files, intact)
    if (!excerpt) return notFound(c, 'this preview changed or is gone')
    const body: PreviewExcerpt = { previewId: record.preview.id, ...excerpt }
    return c.json(body)
  })

  // The text the viewer shows of a text preview: masked, as JSON on this origin. The file as written is a
  // download from the preview origin, never a page.
  api.get('/projects/:p/previews/:id/text', async (c) => {
    const found = await options.lookup(c.req.param('p'))
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    const record = found.index.get(c.req.param('id'))
    if (!record) return notFound(c, 'no such preview')
    if (record.preview.kind !== 'text') return c.json(errorBody('invalid', 'only a text preview has a text'), 400)
    const shown = await readShownText(record, found.files, intact)
    if (!shown) return notFound(c, 'this preview changed or is gone')
    const body: PreviewText = { previewId: record.preview.id, ...shown }
    return c.json(body)
  })

  api.get('/projects/:p/previews/:id/access', async (c) => {
    const found = await options.lookup(c.req.param('p'))
    if (!found) return notFound(c, `no project ${c.req.param('p')}`)
    const record = found.index.get(c.req.param('id'))
    if (!record) return notFound(c, 'no such preview')
    const host = c.req.header('host') ?? '127.0.0.1'
    const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.replace(/:\d+$/, '')
    const access = options.access(c.req.param('p'), record.preview.id, hostname, `http://${host}`)
    if (!access) return c.json(errorBody('internal', 'previews are not being served'), 503)
    return c.json({ previewId: record.preview.id, ...access })
  })
}
