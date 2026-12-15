/**
 * REST calls to this server (ARCHITECTURE §11): JSON in and out, every answer checked against its schema,
 * errors as `ApiError` with the server's code and message. State-changing calls carry the custom header
 * the server requires (§9.1). Commands to Ratchet go through lane D's `commands.svelte.ts`, not here.
 */
import { ErrorBodySchema, type ErrorCode, parse } from '@ratchet-ui/shared'
import type * as v from 'valibot'

export class ApiError extends Error {
  readonly code: ErrorCode | 'network' | 'unreadable'
  readonly status: number

  constructor(code: ApiError['code'], status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

type Method = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

async function call<TSchema extends v.GenericSchema>(
  method: Method,
  path: string,
  schema: TSchema | null,
  body?: unknown,
  signal?: AbortSignal,
): Promise<v.InferOutput<TSchema>> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (method !== 'GET') headers['x-ratchet-ui'] = '1'
  if (body !== undefined) headers['content-type'] = 'application/json'
  let response: Response
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error
    throw new ApiError('network', 0, 'The server cannot be reached.')
  }
  let payload: unknown = null
  const text = await response.text()
  if (text !== '') {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = null
    }
  }
  if (!response.ok) {
    const error = parse(ErrorBodySchema, payload)
    if (error) throw new ApiError(error.error.code, response.status, error.error.message)
    throw new ApiError('internal', response.status, `The server answered ${response.status}.`)
  }
  if (schema === null) return undefined as v.InferOutput<TSchema>
  const value = parse(schema, payload)
  if (value === null)
    throw new ApiError('unreadable', response.status, 'The server sent an answer this page cannot read.')
  return value
}

export const api = {
  get: <T extends v.GenericSchema>(path: string, schema: T, signal?: AbortSignal) =>
    call('GET', path, schema, undefined, signal),
  post: <T extends v.GenericSchema>(path: string, body: unknown, schema: T | null) => call('POST', path, schema, body),
  patch: <T extends v.GenericSchema>(path: string, body: unknown, schema: T | null) =>
    call('PATCH', path, schema, body),
  put: <T extends v.GenericSchema>(path: string, body: unknown, schema: T | null) => call('PUT', path, schema, body),
  delete: (path: string) => call('DELETE', path, null),
}

/** A sentence for the user about a failed call. */
export function errorWords(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Load one view resource for the lifetime of a Svelte effect. Cancelling the effect
 * also suppresses responses already being parsed, which fetch.abort alone cannot undo.
 */
export function readForView<T extends v.GenericSchema>(
  path: string,
  schema: T,
  accept: (value: v.InferOutput<T>) => void,
  fail: (message: string) => void,
): () => void {
  const controller = new AbortController()
  api
    .get(path, schema, controller.signal)
    .then((value) => {
      if (!controller.signal.aborted) accept(value)
    })
    .catch((error: unknown) => {
      if (controller.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
      fail(errorWords(error))
    })
  return () => controller.abort()
}
