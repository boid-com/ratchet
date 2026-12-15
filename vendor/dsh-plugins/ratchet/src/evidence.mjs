/** Versioned, streaming acceptance evidence. This grades protected adapters, never agent prose. */
import { isObject } from './records.mjs'
import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { isAbsolute, join, extname } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

export const EVIDENCE_VERSION = 1
export const EVENT_PREFIX = 'RATCHET_CHECK '
const hash = (value) => createHash('sha256').update(value).digest('hex')

export function relativeArtifact(path) {
  return typeof path === 'string' && path.length > 0 && !isAbsolute(path)
    && !path.includes('\\') && !path.includes('\0') && path.split('/').every((p) => p && p !== '.' && p !== '..')
}

export function artifactDigest(cwd, path) {
  if (!relativeArtifact(path)) throw new Error('artifact path must stay inside the checkout')
  let at = cwd
  for (const part of path.split('/')) {
    at = join(at, part)
    if (lstatSync(at).isSymbolicLink()) throw new Error('artifact symlinks are not accepted')
  }
  const stat = lstatSync(at)
  if (!stat.isFile() || stat.size === 0 || stat.size > 64 * 1024 * 1024) throw new Error('artifact must be a nonempty regular file of at most 64 MiB')
  return { path, bytes: stat.size, sha256: hash(readFileSync(at)) }
}

/** All output is inspected, even when the stored log is truncated. Memory is bounded. */
export function evidenceCollector(policy, { cwd, runId = randomUUID() } = {}) {
  const startedAt = Date.now()
  const decoder = new StringDecoder('utf8')
  let buffer = '', ended = false, complete = false, malformed = false
  const failures = [], assertions = new Map(), artifacts = new Map()
  let context = null
  const fail = (text) => { if (failures.length < 50) failures.push(text) }
  const diagnostics = policy.adapter === 'godot' ? /SCRIPT ERROR|SHADER ERROR|ERROR: Failed to load script/ : null
  function line(text) {
    if (diagnostics?.test(text)) fail(`fatal engine diagnostic: ${text.slice(0, 300)}`)
    if (!text.startsWith(EVENT_PREFIX)) return
    let event
    try { event = JSON.parse(text.slice(EVENT_PREFIX.length)) } catch { malformed = true; return }
    if (!isObject(event) || event.version !== EVIDENCE_VERSION || event.runId !== runId) { malformed = true; return }
    if (complete) { fail('events after completion'); return }
    if (event.type === 'assertion') {
      if (typeof event.id !== 'string' || event.id.length > 200 || assertions.has(event.id) || assertions.size >= 10000
          || !['pass', 'fail', 'skip'].includes(event.status)) { malformed = true; return }
      assertions.set(event.id, event.status)
      if (event.status === 'fail') fail(`assertion failed: ${event.id}`)
    } else if (event.type === 'context') {
      if (context !== null || !isObject(event.values)) { malformed = true; return }
      context = event.values
    } else if (event.type === 'artifact') {
      try {
        if (artifacts.size >= 100 || artifacts.has(event.path)) throw new Error('duplicate or excessive artifacts')
        const digest = artifactDigest(cwd, event.path)
        if (lstatSync(join(cwd, event.path)).mtimeMs < startedAt) throw new Error('artifact predates this check')
        if (event.sha256 !== digest.sha256) throw new Error('artifact hash differs')
        artifacts.set(event.path, digest)
      } catch (error) { fail(`artifact: ${error.message}`) }
    } else if (event.type === 'complete') { complete = event.status === 'pass'; if (!complete) fail('adapter reported incomplete or failed') }
    else malformed = true
  }
  function feed(chunk) {
    buffer += decoder.write(chunk)
    let end
    while ((end = buffer.indexOf('\n')) !== -1) { line(buffer.slice(0, end)); buffer = buffer.slice(end + 1) }
    if (buffer.length > 65536) { malformed = true; buffer = '' }
  }
  function finish(result) {
    if (ended) throw new Error('evidence collector already finished')
    ended = true
    buffer += decoder.end()
    if (buffer) line(buffer)
    if (malformed) fail('malformed, stale, duplicate or oversized evidence event')
    if (!complete) fail('missing successful completion event')
    if (assertions.size === 0) fail('no assertions executed')
    for (const id of policy.requiredAssertions ?? []) {
      if (assertions.get(id) !== 'pass') fail(`required assertion not passed: ${id}`)
    }
    for (const [key, value] of Object.entries(policy.context ?? {})) {
      if (context?.[key] !== value) fail(`wrong or missing environment: ${key}`)
    }
    for (const path of policy.artifacts ?? []) if (!artifacts.has(path)) fail(`missing artifact: ${path}`)
    for (const [path, prior] of artifacts) {
      try { if (artifactDigest(cwd, path).sha256 !== prior.sha256) fail(`artifact changed after capture: ${path}`) }
      catch { fail(`artifact disappeared after capture: ${path}`) }
    }
    if (result.outputFile) {
      const archive = result.outputFile + '.artifacts'
      for (const [path, artifact] of artifacts) {
        try {
          mkdirSync(archive, { recursive: true })
          const suffix = /^[.][a-zA-Z0-9]+$/.test(extname(path)) ? extname(path) : '.bin'
          const storedPath = join(archive, artifact.sha256 + suffix)
          copyFileSync(join(cwd, path), storedPath)
          artifact.storedPath = storedPath
        } catch { fail(`could not preserve artifact: ${path}`) }
      }
    }
    const receipt = { version: EVIDENCE_VERSION, runId, adapter: policy.adapter, policyHash: hash(JSON.stringify(policy)),
      assertions: Object.fromEntries(assertions), context, artifacts: [...artifacts.values()], failures }
    // Process failure/timeout/cancellation always wins; evidence cannot promote it to pass.
    return { ...result, ...(result.state === 'pass' && failures.length ? { state: 'fail', reason: 'evidence', detail: failures.join('; ') } : {}), evidence: receipt }
  }
  return { runId, feed, finish }
}
