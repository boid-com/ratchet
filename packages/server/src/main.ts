/**
 * Entry point.
 *
 * The server first starts itself again, once, as the same process (`execve`), so that two settings that are
 * read only when a process starts hold for it. The arguments, Node's own flags and every other variable are
 * kept, and a setting the caller made is left alone (a later `--no-optimize-for-size` wins).
 *
 * - V8's `--optimize-for-size`: the heap is kept close to what is live. Without it V8 lets the heap grow well
 *   past the live data before it collects: with the demo's three projects 50 MB was live and 450 MB resident,
 *   and rising; with it, 160 MB, flat (lane A, FU2). Requests answer as fast; a first read of everything takes
 *   longer, because it collects more often.
 * - On Linux, glibc's malloc thresholds fixed at glibc's own defaults (setting one turns off its adjustment).
 *   glibc raises its mmap threshold every time a large block is freed, after which blocks of that size come
 *   from the heap and stay there once freed. Reading DSH session logs decodes many frames with a 2 MB window
 *   each, so a server watching the real platformer run held 327 MB resident with 24 MB of live heap; with the
 *   thresholds fixed it settles near 210 MB (lane A, A7).
 *
 * `node:sqlite` still announces itself as experimental on every start; that one warning is dropped (every
 * other warning is printed as usual) before the rest of the server loads.
 */
const MEMORY_FLAG = '--optimize-for-size'
const MALLOC_SETTING = 'MALLOC_TRIM_THRESHOLD_'
const GLIBC_DEFAULT_TRIM = '131072'

const flags = process.execArgv.includes(MEMORY_FLAG) ? [] : [MEMORY_FLAG]
const malloc =
  process.platform === 'linux' && process.env[MALLOC_SETTING] === undefined
    ? { [MALLOC_SETTING]: GLIBC_DEFAULT_TRIM }
    : {}
if ((flags.length > 0 || Object.keys(malloc).length > 0) && process.execve) {
  try {
    process.execve(process.execPath, [process.execPath, ...flags, ...process.execArgv, ...process.argv.slice(1)], {
      ...process.env,
      ...malloc,
    })
  } catch {
    // Not possible here: run as started, with V8's and glibc's own settings.
  }
}

process.removeAllListeners('warning')
process.on('warning', (warning) => {
  if (warning.name === 'ExperimentalWarning' && /SQLite/i.test(warning.message)) return
  console.warn(`${warning.name}: ${warning.message}`)
})
await import('./cli.ts')
