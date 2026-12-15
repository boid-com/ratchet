/** Deterministic, seeded sampling across operator families and files. No mutation is applied here. */
import { createHash } from 'node:crypto'
import { RatchetError } from './errors.mjs'

/** @typedef {import('./mutate.mjs').Mutant} Mutant */

/**
 * A small seeded pseudo-random generator (mulberry32 over a hash of the seed).
 * @param {number | string} seed converted with `String`, so `7` and `'7'` give the same sequence
 * @returns {() => number} each call returns the next number in [0, 1)
 */
export function createRng(seed) {
  let state = createHash('sha1').update(String(seed)).digest().readUInt32BE(0)
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * The mutants grouped by operator, each group in a seeded random order.
 * @param {Mutant[]} list
 * @param {() => number} rng
 * @returns {{ pool: number[], rank: number, quota: number, taken: number, cursor: number }[]} `pool` holds
 *   indexes into `list`; `rank` breaks ties between groups
 */
function operatorGroups(list, rng) {
  const pools = new Map()
  list.forEach((mutant, index) => {
    if (!pools.has(mutant.operator)) pools.set(mutant.operator, [])
    pools.get(mutant.operator).push(index)
  })
  return Array.from(pools.values(), (pool) => {
    for (let i = pool.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1))
      ;[pool[i], pool[j]] = [pool[j], pool[i]]
    }
    return { pool, rank: rng(), quota: 0, taken: 0, cursor: 0 }
  })
}

/**
 * Give every group its share of `count` picks, in proportion to its size (largest remainder). When
 * `count` is at least the number of groups, a group left with nothing takes one pick from the richest.
 * @param {{ pool: number[], rank: number, quota: number }[]} groups
 * @param {number} count picks to distribute, less than `total`
 * @param {number} total number of mutants in all groups
 * @returns {void}
 */
function assignQuotas(groups, count, total) {
  let left = count
  const remainders = new Map()
  for (const group of groups) {
    const scaled = count * group.pool.length
    const remainder = scaled % total
    group.quota = (scaled - remainder) / total
    remainders.set(group, remainder)
    left -= group.quota
  }
  const byRemainder = [...groups].sort((a, b) => remainders.get(b) - remainders.get(a) || a.rank - b.rank)
  for (const group of byRemainder.slice(0, left)) group.quota += 1
  if (count < groups.length) return
  for (const group of groups) {
    if (group.quota > 0) continue
    const [richest] = [...groups].sort((a, b) => b.quota - a.quota || a.rank - b.rank)
    richest.quota -= 1
    group.quota = 1
  }
}

/**
 * How much a group is owed, as a sort key: groups below their quota come first, the emptiest first.
 * @param {{ quota: number, taken: number }} group
 * @returns {number}
 */
function fill(group) {
  return group.taken < group.quota ? group.taken / group.quota : 1 + group.taken
}

/**
 * The next mutant of a group that is not chosen and whose line has no pick in this round.
 * @param {{ pool: number[], cursor: number }} group
 * @param {string[]} lineOf the line key of every mutant
 * @param {Set<string>} usedLines
 * @param {Set<number>} chosen
 * @returns {number} an index into the list, or -1
 */
function firstFree(group, lineOf, usedLines, chosen) {
  while (group.cursor < group.pool.length) {
    const index = group.pool[group.cursor]
    if (!chosen.has(index) && !usedLines.has(lineOf[index])) return index
    group.cursor += 1
  }
  return -1
}

/**
 * The next pick of the round: from the group that is owed most (the rarer operator first when equal), a
 * mutant on a line without a pick in this round.
 * @param {{ pool: number[], rank: number, quota: number, taken: number, cursor: number }[]} groups
 * @param {string[]} lineOf
 * @param {Set<string>} usedLines
 * @param {Set<number>} chosen
 * @returns {number} an index into the list, or -1 when every line with a mutant left has a pick
 */
function nextPick(groups, lineOf, usedLines, chosen) {
  const order = [...groups].sort((a, b) => fill(a) - fill(b) || a.pool.length - b.pool.length || a.rank - b.rank)
  for (const group of order) {
    const index = firstFree(group, lineOf, usedLines, chosen)
    if (index === -1) continue
    group.taken += 1
    return index
  }
  return -1
}

/**
 * One mutant for as many operators as possible, each on a line of its own: a maximum matching of
 * operators to lines, found with augmenting paths. An operator whose few lines also carry other
 * operators is thereby not crowded out of the sample.
 * @param {{ pool: number[], taken: number }[]} groups each matched group gets `taken` set to 1
 * @param {string[]} lineOf the line key of every mutant
 * @returns {number[]} indexes into the list, at most one per group, all on different lines
 */
function firstPicks(groups, lineOf) {
  const holders = new Map()
  const claim = (group, visited) => {
    for (const index of group.pool) {
      const line = lineOf[index]
      if (visited.has(line)) continue
      visited.add(line)
      // A line that is taken is given up only when its holder finds another one.
      if (holders.has(line) && !claim(holders.get(line).group, visited)) continue
      holders.set(line, { group, index })
      return true
    }
    return false
  }
  for (const group of groups) claim(group, new Set())
  return Array.from(holders.values(), ({ group, index }) => {
    group.taken = 1
    return index
  })
}

/**
 * A deterministic sample of at most `count` mutants.
 *
 * Picks are made in rounds. In a round every line gives at most one mutant, and a new round starts only
 * when no line without a pick has a mutant left: no two picks share a line until every mutable line has
 * one. Within that rule the operators are represented in proportion to their number of mutants, and
 * when `count` is at least the number of operators present, every operator gets a pick in the first
 * round as far as there are different lines for them.
 *
 * @param {Iterable<Mutant>} mutants usually the result of `listMutants`
 * @param {object} options
 * @param {number} options.count the largest number of mutants to return; a fraction is rounded down
 * @param {number | string} options.seed the same seed and the same mutants give the same sample
 * @returns {Mutant[]} the sample in the order of `mutants` (file order); all of them when `count` is at
 *   least their number
 * @throws {RatchetError} `E_USAGE` when `count` is not a number of at least 0
 */
export function sampleMutants(mutants, options = {}) {
  const { count, seed } = options
  if (typeof count !== 'number' || !(count >= 0)) {
    throw new RatchetError('E_USAGE', 'sampleMutants: options.count must be a number of at least 0')
  }
  const list = Array.from(mutants)
  const wanted = Math.floor(count)
  if (wanted >= list.length) return list
  if (wanted === 0) return []
  const groups = operatorGroups(list, createRng(seed))
  assignQuotas(groups, wanted, list.length)
  const lineOf = list.map((mutant) => `${mutant.path}\0${mutant.line}`)
  const chosen = new Set(wanted >= groups.length ? firstPicks(groups, lineOf) : [])
  let usedLines = new Set(Array.from(chosen, (index) => lineOf[index]))
  while (chosen.size < wanted) {
    const index = nextPick(groups, lineOf, usedLines, chosen)
    if (index !== -1) {
      chosen.add(index)
      usedLines.add(lineOf[index])
      continue
    }
    if (usedLines.size === 0) break
    usedLines = new Set()
    for (const group of groups) group.cursor = 0
  }
  return [...chosen].sort((a, b) => a - b).map((index) => list[index])
}
