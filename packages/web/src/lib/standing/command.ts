/**
 * A remedy's command as a person copies it into a shell (RS brief, section 4: "a remedy is shown as the
 * command, in words and as text to copy"). The words are the server's; a word with anything a shell would
 * read differently is single-quoted.
 */
const PLAIN = /^[A-Za-z0-9_@%+=:,./-]+$/
/**
 * The program the server could not name (`<this project's ratchet>` when the registry names no entry): a marker
 * for a person to replace, shown as it is. Quoted, it would read as noise and still not run.
 */
const PROGRAM_PLACEHOLDER = /^<[^<>]+>$/

/**
 * @param words the command's words, as the standing's remedy gives them
 * @returns one line to copy
 */
export function shellLine(words: readonly string[]): string {
  return words
    .map((word, i) =>
      (i === 0 && PROGRAM_PLACEHOLDER.test(word)) || (word !== '' && PLAIN.test(word))
        ? word
        : `'${word.replaceAll("'", "'\\''")}'`,
    )
    .join(' ')
}

/**
 * RS-CMD: the project's own Ratchet line a step starts with (`node <entry> --repo <dir> [--state <dir>]`, as the
 * server composes it), or null for a step that is no Ratchet command or names no line.
 */
export function ratchetLineIn(words: readonly string[]): string[] | null {
  if (words[0] !== 'node' || !(words[1] ?? '').endsWith('ratchet.mjs')) return null
  let end = 2
  while ((words[end] === '--repo' || words[end] === '--state') && words[end + 1] !== undefined) end += 2
  return end > 2 ? words.slice(0, end) : null
}

/** The one line the Ratchet steps share, when they share one (every remedy of a project does). */
export function sharedRatchetLine(steps: readonly { command: readonly string[] | null }[]): string[] | null {
  const lines = steps.flatMap((step) => {
    const line = step.command === null ? null : ratchetLineIn(step.command)
    return line === null ? [] : [line]
  })
  const [first] = lines
  return first !== undefined && lines.every((line) => shellLine(line) === shellLine(first)) ? first : null
}

/**
 * The project's Ratchet, named once for a shell (`ratchet() { node … --repo … "$@"; }`), so that every step reads as
 * Ratchet's own words and runs as given in that shell: a full line on each step would not fit a phone.
 */
export function ratchetFunction(line: readonly string[]): string {
  return `ratchet() { ${shellLine(line)} "$@"; }`
}

/** A step's command as shown and copied: `ratchet <words>` once the line is named, else the whole command. */
export function stepLine(words: readonly string[], line: readonly string[] | null): string {
  if (line === null || !line.every((word, i) => words[i] === word)) return shellLine(words)
  return shellLine(['ratchet', ...words.slice(line.length)])
}
