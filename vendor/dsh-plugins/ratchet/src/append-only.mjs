/**
 * Append-only paths (DESIGN.md section 6.4, RR-10): `parallel.appendOnlyPaths` names files that tasks only ever add
 * to at the end (a status log every task writes a section into). Two changes that both add to the end of such a file
 * always conflict in a three-way merge, though neither touches what the other wrote. Wherever ratchet applies a
 * change onto a tip that moved, or takes one back out from under later work, such a file is merged by what an append
 * means instead, each in its own direction:
 *
 * - `apply` (a replay, a carried start): the tip and the change both added whole lines after the base's last line; the
 *   result is the tip's file, then the change's addition (the order of integration);
 * - `take-out` (a batched take-back): the change being taken out added whole lines after the last line of the file
 *   before it, and the tip added whole lines after the change; the result is the file before the change, then what the
 *   tip added after it.
 *
 * Nothing else is merged this way. A side that changed or removed anything the base holds (a shorter file included), a
 * change that is not the direction's, an addition that continues the base's unended last line, a file that is missing,
 * not a regular file or of another mode on one side, a file larger than `limits.maxFileBytes`, and any conflict that
 * is not one of content, all stay the conflict git reports. The result is a tree like any other merge's: whatever is
 * done with it is gated as before.
 */

const REGULAR_FILE_MODES = Object.freeze(['100644', '100755'])

/** The type `git merge-tree` gives a conflict in a file's content. */
const CONTENT_CONFLICT = 'CONFLICT (contents)'

/**
 * @param {{ parallel?: { appendOnlyPaths?: string[] } }} config
 * @returns {string[]} the append-only paths
 */
export function appendOnlyPaths(config) {
  return config.parallel?.appendOnlyPaths ?? []
}

/**
 * The paths two flows may not both be able to edit at once (section 6.4): `parallel.serializePaths` without the
 * append-only ones, whose additions are merged at integration instead of kept apart.
 * @param {{ parallel: { serializePaths: string[], appendOnlyPaths?: string[] } }} config
 * @returns {string[]}
 */
export function serializedPaths(config) {
  const merged = appendOnlyPaths(config)
  return config.parallel.serializePaths.filter((path) => !merged.includes(path))
}

/**
 * @param {Buffer} whole
 * @param {Buffer} start
 * @returns {boolean} whether `whole` begins with `start`, byte for byte
 */
function beginsWith(whole, start) {
  return whole.length >= start.length && whole.subarray(0, start.length).equals(start)
}

/**
 * The line end a file uses: CRLF when its last ended line ends so, else LF.
 * @param {Buffer} text
 * @returns {Buffer}
 */
function lineEndOf(text) {
  const at = text.lastIndexOf(0x0a)
  return Buffer.from(at > 0 && text[at - 1] === 0x0d ? '\r\n' : '\n')
}

/**
 * What `after` adds to `before` as whole lines, or null when it is not that: `after` must begin with `before`, and when
 * `before` does not end its last line, the addition must begin by ending it (that line end is not part of the
 * addition: it belongs to `before`'s last line).
 * @param {Buffer} before
 * @param {Buffer} after
 * @returns {Buffer | null}
 */
function addedLines(before, after) {
  if (!beginsWith(after, before)) return null
  const added = after.subarray(before.length)
  if (before.length === 0 || before.at(-1) === 0x0a || added.length === 0) return added
  if (added[0] === 0x0a) return added.subarray(1)
  if (added[0] === 0x0d && added[1] === 0x0a) return added.subarray(2)
  return null
}

/**
 * `head` followed by the lines `tail`; a head that does not end its last line gets its line end first.
 * @param {Buffer} head
 * @param {Buffer} tail
 * @returns {Buffer}
 */
function followedBy(head, tail) {
  if (tail.length === 0) return head
  const open = head.length > 0 && head.at(-1) !== 0x0a
  return Buffer.concat(open ? [head, lineEndOf(Buffer.concat([head, tail])), tail] : [head, tail])
}

/** The directions an append-only file is merged in (see the head of this file). */
export const DIRECTIONS = Object.freeze(['apply', 'take-out'])

/**
 * The merge of an append-only file, or null when the three contents are not appends of one another in `direction`.
 * @param {{ base: Buffer, ours: Buffer, theirs: Buffer, direction: 'apply' | 'take-out' }} contents `ours`: the tip;
 *   `theirs`: what is applied (`apply`: the change; `take-out`: the file before the change being taken out, whose
 *   result `base` is)
 * @returns {Buffer | null}
 */
export function mergeAppends({ base, ours, theirs, direction }) {
  if (!DIRECTIONS.includes(direction)) throw new TypeError(`mergeAppends: direction must be one of ${DIRECTIONS.join(', ')}`)
  const later = addedLines(base, ours)
  if (later === null) return null
  if (direction === 'apply') {
    const added = addedLines(base, theirs)
    return added === null ? null : followedBy(ours, added)
  }
  // The change being taken out added whole lines to `theirs` (so `base` is longer); what the tip added after it stays.
  if (theirs.length >= base.length || addedLines(theirs, base) === null) return null
  return followedBy(theirs, later)
}

/**
 * One append-only path of a conflicting merge, merged as appends; null when it cannot be.
 * @param {object} ctx
 * @param {{ path: string, base: string, ours: string, theirs: string, direction: string }} facts
 * @returns {Promise<{ content: Buffer, mode: string } | null>}
 */
async function mergedFile(ctx, { path, base, ours, theirs, direction }) {
  const sides = []
  for (const rev of [base, ours, theirs]) {
    const file = await ctx.git.readFile(rev, path, { maxBytes: ctx.config.limits.maxFileBytes })
    if (file === null || file.type !== 'blob' || file.truncated || !REGULAR_FILE_MODES.includes(file.mode)) return null
    sides.push(file)
  }
  if (sides.some((file) => file.mode !== sides[0].mode)) return null
  const content = mergeAppends({ base: sides[0].data, ours: sides[1].data, theirs: sides[2].data, direction })
  return content === null ? null : { content, mode: sides[0].mode }
}

/**
 * `git.mergeTree` with the append-only paths merged as appends (see the head of this file). With no such path
 * configured, and for a merge that does not conflict, this is `git.mergeTree` itself.
 *
 * @param {object} ctx
 * @param {{ base: string, ours: string, theirs: string, direction: 'apply' | 'take-out' }} merge as `git.mergeTree`,
 *   with the merge base given: `base..theirs` is applied onto `ours`. `direction`: `apply` when `theirs` is a change
 *   brought onto the tip, `take-out` when `theirs` is the commit before a change taken back out (`base`)
 * @returns {Promise<{ conflict: false, tree: string, appended?: string[] } | { conflict: true, tree: string, paths: string[], messages: object[] }>}
 *   `appended`: the paths merged as appends. A conflict names only the paths that remain in conflict
 */
export async function mergeTreeAppending(ctx, { base, ours, theirs, direction }) {
  if (!DIRECTIONS.includes(direction)) throw new TypeError(`mergeTreeAppending: direction must be one of ${DIRECTIONS.join(', ')}`)
  const merged = await ctx.git.mergeTree({ base, ours, theirs })
  const listed = appendOnlyPaths(ctx.config)
  if (!merged.conflict || listed.length === 0) return merged
  const conflicts = merged.messages.filter((message) => message.type.startsWith('CONFLICT'))
  const ofContent = (path) => conflicts.filter((message) => message.paths.includes(path)).every((message) => message.type === CONTENT_CONFLICT)
  const files = {}
  for (const path of merged.paths) {
    if (!listed.includes(path) || !ofContent(path)) continue
    const file = await mergedFile(ctx, { path, base, ours, theirs, direction })
    if (file !== null) files[path] = file
  }
  const appended = Object.keys(files)
  if (appended.length === 0) return merged
  const left = merged.paths.filter((path) => !appended.includes(path))
  // A conflict git reports that is not the content of a file merged here stands, whatever it is about.
  const others = conflicts.filter((message) => message.type !== CONTENT_CONFLICT || !message.paths.every((path) => appended.includes(path)))
  if (left.length > 0) return { ...merged, paths: left, messages: merged.messages.filter((message) => !message.paths.every((path) => appended.includes(path))) }
  if (others.length > 0) return merged
  const { tree } = await ctx.git.buildCommit({ base: merged.tree, files, message: 'ratchet: append-only files merged' })
  return { conflict: false, tree, appended }
}
