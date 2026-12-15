/**
 * Capture recipe routes (PRODUCT REV-10; lane F, E8):
 *
 *   GET    /api/projects/:p/captures          the recipe, its runs (newest first), the tools it may call
 *   PUT    /api/projects/:p/captures/recipe   save the recipe (operate mode) and run it on the branch's tip
 *   DELETE /api/projects/:p/captures/recipe   remove it (runs and their previews stay)
 *   POST   /api/projects/:p/captures/run      run it again on the branch's tip now
 *
 * A recipe runs a command on this machine, so every change is refused for a project in observe-only mode.
 */
import { CaptureRecipeUpdateSchema, type CaptureStatus, errorBody } from '@ratchet-ui/shared'
import type { Context, Hono } from 'hono'
import * as v from 'valibot'
import type { ServerContext } from '../module.ts'
import { type CaptureRunner, SCREENSHOT_TOOL } from '../review/previews/capture.ts'

export function captureRoutes(
  api: Hono,
  server: ServerContext,
  runnerOf: (projectId: string) => Promise<CaptureRunner | null>,
): void {
  const found = async (c: Context) => {
    const id = c.req.param('p') ?? ''
    const context = server.project(id)
    if (context === null) return { error: c.json(errorBody('not_found', 'no such project'), 404) }
    const runner = await runnerOf(id)
    if (runner === null)
      return { error: c.json(errorBody('not_found', 'this server keeps no previews for that project'), 404) }
    return { runner, mode: context.mode, id }
  }
  const operateOnly = (c: Context) =>
    c.json(errorBody('observe_only', 'a capture recipe runs a command: the project is observe-only'), 403)
  const status = (runner: CaptureRunner): CaptureStatus => ({
    recipe: runner.recipe(),
    runs: runner.runs().slice(0, 50),
    tools: { screenshot: SCREENSHOT_TOOL },
  })

  api.get('/projects/:p/captures', async (c) => {
    const got = await found(c)
    if ('error' in got) return got.error
    return c.json(status(got.runner))
  })

  api.put('/projects/:p/captures/recipe', async (c) => {
    const got = await found(c)
    if ('error' in got) return got.error
    if (got.mode !== 'operate') return operateOnly(c)
    const body = v.safeParse(CaptureRecipeUpdateSchema, await c.req.json().catch(() => null))
    if (!body.success)
      return c.json(
        errorBody('invalid', 'the recipe needs a command (at most 4,000 characters) and a time limit of 5–900 s'),
        400,
      )
    got.runner.setRecipe(body.output, server.user)
    return c.json(status(got.runner))
  })

  api.delete('/projects/:p/captures/recipe', async (c) => {
    const got = await found(c)
    if ('error' in got) return got.error
    if (got.mode !== 'operate') return operateOnly(c)
    got.runner.clearRecipe()
    return c.json(status(got.runner))
  })

  api.post('/projects/:p/captures/run', async (c) => {
    const got = await found(c)
    if ('error' in got) return got.error
    if (got.mode !== 'operate') return operateOnly(c)
    if (got.runner.recipe() === null) return c.json(errorBody('invalid', 'the project has no capture recipe'), 400)
    if (!got.runner.runTip()) return c.json(errorBody('invalid', 'the finished-work branch has not moved yet'), 400)
    return c.json(status(got.runner))
  })
}
