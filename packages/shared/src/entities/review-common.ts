/** Primitives shared by the review schemas. */
import * as v from 'valibot'

/** A git object id: SHA-1 (40 hex) or SHA-256 (64 hex). */
export const CommitIdSchema = v.pipe(v.string(), v.regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/))

/** An ISO-8601 UTC timestamp as Ratchet writes it. */
export const TimeSchema = v.pipe(v.string(), v.isoTimestamp())

export const Count = v.pipe(v.number(), v.integer(), v.minValue(0))

export const TryNumber = v.pipe(v.number(), v.integer(), v.minValue(1))
