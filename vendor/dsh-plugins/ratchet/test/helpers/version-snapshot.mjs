import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

/** Independent expectations for either the source tree or a deployment with a valid RELEASE marker. */
export function versionSnapshot() {
  const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
  let commit = null
  try {
    commit = readFileSync(new URL('../../RELEASE', import.meta.url), 'utf8').split('\n', 1)[0].trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (commit !== null) assert.match(commit, /^[0-9a-f]{7,40}$/, 'the test snapshot has a valid RELEASE marker')
  return { version, commit, text: `${version}${commit === null ? '' : ` (${commit})`}\n` }
}
