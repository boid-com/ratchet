/**
 * Where this process's revision counters start (ARCHITECTURE §10).
 *
 * A revision only means something inside the server process that handed it out: the changes a resuming
 * client is sent come from buffers in memory. But a browser tab outlives a restart of the server, and
 * resubscribes with the last revision it saw. If every process counted from zero, that old number would
 * often be a valid one again (a quiet project is at revision 1 in every process), and the tab would be told
 * "you are current", or be sent later changes to apply on top of a state this process never had.
 *
 * So each process starts counting at its start time in milliseconds. No process hands out a thousand
 * revisions a second for its whole life, so a later process always starts above anything an earlier one
 * gave out: a `since` from an earlier process is below every buffer here, and the client gets a snapshot.
 */
export const FIRST_REVISION = Date.now()
