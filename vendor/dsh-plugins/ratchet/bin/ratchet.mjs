#!/usr/bin/env node
// CLI entry. All behaviour lives in src/cli.mjs; this file only maps its result to an exit code.
import { main } from '../src/cli.mjs'

// A reader of the diagnostics that has gone away (a client that died, DESIGN.md section 11.7) must not end a
// command in the middle of its work: what would have been written is dropped.
process.stderr.on('error', (error) => {
  if (error?.code !== 'EPIPE') throw error
})

// Section 11.7: SIGUSR2 is ignored once a command is done (main() has removed its own listener), while the
// process flushes its output and exits. Installed only now: before main(), a SIGUSR2 must still call a wait off.
const ignoreCallOff = () => process.on('SIGUSR2', () => {})

main(process.argv.slice(2)).then(
  (code) => {
    ignoreCallOff()
    process.exitCode = Number.isInteger(code) ? code : 0
  },
  (error) => {
    ignoreCallOff()
    process.stderr.write(`ratchet: internal error: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  },
)
