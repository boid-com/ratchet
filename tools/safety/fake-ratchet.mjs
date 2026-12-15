#!/usr/bin/env node
// A stand-in for the Ratchet CLI that records every invocation (TESTING §4.2: no CLI when observing).
// Each call appends one JSON line { argv, cwd, at } to $FAKE_RATCHET_CALLS_LOG (deliberately not a RATCHET_*
// name: the server's launcher strips those from Ratchet's environment) and answers with a
// refusal document, so nothing that calls it can mistake it for success.
import { appendFileSync } from 'node:fs'

const log = process.env.FAKE_RATCHET_CALLS_LOG
if (log)
  appendFileSync(
    log,
    `${JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), at: new Date().toISOString() })}\n`,
  )
process.stdout.write(
  `${JSON.stringify({ error: { code: 'E_FAKE', message: 'fake ratchet: recorded, did nothing' } })}\n`,
)
process.exitCode = 3
