/**
 * What is at the path the New project wizard was given (PRJ-4): nothing yet, an empty folder, a git
 * repository with a commit, or something the wizard must not touch. Reads only: the file system and the
 * read-only git module (ruling 4).
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { RegressionFormat, SetupInspection } from '@ratchet-ui/shared'
import { createReadonlyGit } from '../git/readonly.ts'

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** The text git printed, or null when it failed (not a repository, no commit). */
async function gitText(path: string, args: readonly string[]): Promise<string | null> {
  try {
    return (await createReadonlyGit(path).text('rev-parse', args)).trim()
  } catch {
    return null
  }
}

/** Starting values for the testing step, from the repository's own files. */
function suggest(path: string): SetupInspection['suggested'] {
  const has = (name: string) => existsSync(join(path, name))
  let test = ''
  try {
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')) as { scripts?: { test?: unknown } }
    if (typeof manifest.scripts?.test === 'string' && manifest.scripts.test.trim() !== '') test = 'npm test'
  } catch {
    // No manifest, or not one npm can read: nothing to suggest.
  }
  const setup = has('package-lock.json') ? 'npm ci' : has('package.json') ? 'npm install' : ''
  const protectedPaths = [
    ...['test', 'tests', 'spec', '__tests__'].filter((dir) => isDirectory(join(path, dir))).map((dir) => `${dir}/**`),
    ...['package.json', 'package-lock.json'].filter(has),
  ]
  const format: RegressionFormat = 'exit'
  return { regression: test, format, setup, protected: protectedPaths }
}

const NONE: SetupInspection['suggested'] = { regression: '', format: 'exit', setup: '', protected: [] }

/** Look at a path; never throws for what is found there. */
export async function inspectPath(input: string): Promise<SetupInspection> {
  const path = resolve(input)
  const base = { path, exists: false, empty: false, repository: false, branch: null, hasCommit: false, ratchet: false }
  const refuse = (problem: string, found: Partial<SetupInspection> = {}): SetupInspection => ({
    ...base,
    ...found,
    plan: 'refuse',
    problem,
    suggested: found.suggested ?? NONE,
  })

  if (!existsSync(path)) {
    if (!isDirectory(dirname(path)))
      return refuse(`The folder ${dirname(path)} does not exist; the new folder goes inside one that does.`)
    return { ...base, plan: 'create', problem: null, suggested: NONE }
  }
  if (!isDirectory(path)) return refuse('This is a file, not a folder.', { exists: true })
  const empty = readdirSync(path).length === 0
  if (empty) return { ...base, exists: true, empty: true, plan: 'create', problem: null, suggested: NONE }

  const ratchet = existsSync(join(path, '.ratchet', 'config.json'))
  const top = await gitText(path, ['--show-toplevel'])
  const repository = top !== null && realpathSync(top) === realpathSync(path)
  const commit = repository ? await gitText(path, ['--verify', '--quiet', 'HEAD^{commit}']) : null
  const hasCommit = commit !== null && commit !== ''
  const branchName = hasCommit ? await gitText(path, ['--abbrev-ref', 'HEAD']) : null
  const branch = branchName === null || branchName === 'HEAD' ? null : branchName
  const found = { exists: true, empty: false, repository, branch, hasCommit, ratchet, suggested: suggest(path) }

  if (ratchet) return refuse('A Ratchet project already lives here. Add it from the Projects page instead.', found)
  if (top !== null && !repository) {
    return refuse(
      `This folder is inside the repository ${top}. Choose the repository's top folder, or an empty folder.`,
      found,
    )
  }
  if (!repository)
    return refuse('This folder has files but is not a git repository. Choose an empty folder or a repository.', found)
  if (!hasCommit)
    return refuse('The repository has no commit yet. Ratchet starts from a commit: make a first one.', found)
  if (branch === null)
    return refuse('The repository has no branch checked out. Check out its main branch first.', found)
  return { ...base, ...found, plan: 'existing', problem: null }
}
