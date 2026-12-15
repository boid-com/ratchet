/** Times each hop of a journey and prints it (WP I3: every journey prints its measured latencies). */
export interface Hops {
  /** The hop that just ended: prints how long it took since the previous one (or the start). */
  done(what: string): number
}

export function hops(journey: string): Hops {
  let last = Date.now()
  return {
    done(what) {
      const now = Date.now()
      const ms = now - last
      last = now
      console.log(`journey ${journey}: ${what}: ${ms} ms`)
      return ms
    },
  }
}
