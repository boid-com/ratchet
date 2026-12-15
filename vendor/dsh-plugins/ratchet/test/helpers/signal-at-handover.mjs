#!/usr/bin/env node
/**
 * The CLI, with one signal sent to this process at the moment a command takes SIGINT, SIGTERM and SIGHUP over
 * from main()'s default handler: just before the first listener for that signal is removed (NX-20). The signal
 * is then caught but not yet delivered while the listeners change, as a Ctrl-C a moment earlier would be.
 * The signal's name is in HANDOVER_SIGNAL; the arguments are ratchet's.
 */
import { main } from '../../src/cli.mjs'

const name = process.env.HANDOVER_SIGNAL
const removeListener = process.removeListener
let sent = false
process.removeListener = function removeListenerAfterSignal(event, listener) {
  if (!sent && event === name) {
    sent = true
    process.kill(process.pid, name)
  }
  return removeListener.call(this, event, listener)
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    process.stderr.write(`ratchet: internal error: ${error?.stack ?? error}\n`)
    process.exitCode = 1
  },
)
