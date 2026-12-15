/**
 * Evidence files of a try (ARCHITECTURE §11: `GET /api/projects/:p/tasks/:task/attempts/:n/files/:name`):
 * the worker's report, the receipts, the diff, check and counterexample outputs, the brief. Text only,
 * masked (RULINGS 6), at most `MAX_EVIDENCE_BYTES` per request, cut after a line (`?from=` reads further). Only a plain name
 * that the try's directory lists is served: no paths, no traversal.
 */
import { join } from 'node:path'
import { type EvidenceFile, type EvidenceList, errorBody } from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import type { ServerContext } from '../module.ts'
import { REDACTED } from '../redact.ts'

export const MAX_EVIDENCE_BYTES = 512 * 1024
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const TASK = /^[A-Za-z0-9_-]{1,64}$/
const decoder = new TextDecoder('utf-8', { fatal: false })

export function evidenceRoutes(api: Hono, server: ServerContext, mask: (text: string) => string): void {
  api.get('/projects/:p/tasks/:task/attempts/:n/files', async (c) => {
    const project = server.project(c.req.param('p'))
    if (project === null) return notFound(c, 'no such project')
    const task = c.req.param('task')
    const attempt = c.req.param('n')
    if (!TASK.test(task) || !/^\d{1,9}$/.test(attempt)) return c.json(errorBody('invalid', 'not a task or try'), 400)
    const names = await project.files.list(join(project.project.stateDir, 'evidence', task, String(Number(attempt))))
    const body: EvidenceList = { names: names === null ? null : names.filter((name) => NAME.test(name)).sort() }
    return c.json(body)
  })

  api.get('/projects/:p/tasks/:task/attempts/:n/files/:name', async (c) => {
    const project = server.project(c.req.param('p'))
    if (project === null) return notFound(c, 'no such project')
    const task = c.req.param('task')
    const attempt = c.req.param('n')
    const name = c.req.param('name')
    if (!TASK.test(task) || !/^\d{1,9}$/.test(attempt) || !NAME.test(name)) {
      return c.json(errorBody('invalid', 'not a task, try or file name'), 400)
    }
    const from = Number(c.req.query('from') ?? '0')
    if (!Number.isInteger(from) || from < 0) return c.json(errorBody('invalid', 'from must be a byte offset'), 400)
    const dir = join(project.project.stateDir, 'evidence', task, String(Number(attempt)))
    const names = await project.files.list(dir)
    if (names === null || !names.includes(name)) return notFound(c, 'no such file in this try')
    const path = join(dir, name)
    const stat = await project.files.stat(path)
    if (stat === null || !stat.isFile) return notFound(c, 'no such file in this try')
    const end = Math.min(stat.size, from + MAX_EVIDENCE_BYTES)
    const read = (await project.files.readRange(path, from, end)) ?? Buffer.alloc(0)
    const bytes = end < stat.size ? wholeLines(read) : read
    const body: EvidenceFile = {
      name,
      bytes: stat.size,
      from,
      to: from + bytes.length,
      text: maskPart(mask, decoder.decode(bytes).replaceAll('\u0000', '�')),
      modifiedAt: new Date(stat.mtimeMs).toISOString(),
    }
    return c.json(body)
  })
}

/**
 * A part that is not the file's end stops after its last newline, so no character and no line is split
 * between parts: the mask sees every line whole. A part with no newline at all is kept as read.
 */
function wholeLines(bytes: Buffer): Buffer {
  const newline = bytes.lastIndexOf(0x0a)
  return newline < 0 ? bytes : bytes.subarray(0, newline + 1)
}

/** Mask one part; a private key that the part boundary cuts is masked as far as this part holds it. */
function maskPart(mask: (text: string) => string, text: string): string {
  return mask(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*$/, REDACTED)
    .replace(/^[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/, REDACTED)
}

function notFound(c: Context, message: string) {
  return c.json(errorBody('not_found', message), 404)
}
