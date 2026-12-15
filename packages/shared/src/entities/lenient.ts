/**
 * Lenient parsing of Ratchet's records (RULINGS 8).
 *
 * Thirteen Ratchet releases wrote the live data, and later releases will add fields and codes. A record
 * schema is therefore built only from `req` and `opt` fields: a field whose value does not fit takes its
 * fallback, and `parseRecord` notes the problem on the result instead of throwing. One odd record never
 * fails a whole read; it is kept, marked with `problem`, and shown as partly unreadable.
 *
 * Unknown fields are dropped by `v.object` (the browser receives only what a schema names) and kept by
 * `v.looseObject` (journal events, which pass through with their own fields).
 */
import * as v from 'valibot'

/** The problems the running `parseRecord` call has found so far; null outside a call. Parsing is synchronous. */
let found: string[] | null = null

function issueText(dataset: { issues?: readonly { message: string }[] | undefined } | undefined): string {
  return dataset?.issues?.[0]?.message ?? 'unreadable'
}

/**
 * A field Ratchet always writes: a missing or ill-typed value takes `fallback` and is noted as a problem.
 * @param name the field name, for the problem note
 */
export function req<const TSchema extends v.GenericSchema>(
  name: string,
  schema: TSchema,
  fallback: v.InferOutput<TSchema>,
) {
  return v.fallback(schema, (dataset) => {
    found?.push(`${name}: ${issueText(dataset)}`)
    return fallback
  })
}

/**
 * A field some releases do not write: a missing value takes `fallback` silently; an ill-typed one takes it
 * too and is noted as a problem.
 */
export function opt<const TSchema extends v.GenericSchema>(
  name: string,
  schema: TSchema,
  fallback: v.InferOutput<TSchema>,
) {
  return req(name, v.optional(schema, fallback as never), fallback)
}

/**
 * A list of records some releases do not write: an item that is not an object is dropped and noted, and each
 * other item is read leniently with `item`, so one odd entry never empties the list.
 */
export function items<const TSchema extends v.GenericSchema>(name: string, item: TSchema) {
  const list = v.pipe(
    v.array(v.unknown()),
    v.transform((values) =>
      values.flatMap((value, i): v.InferOutput<TSchema>[] => {
        const parsed = isPlainObject(value) ? v.safeParse(item, value) : null
        if (parsed?.success) return [parsed.output]
        found?.push(`${name}[${i}]: not a record`)
        return []
      }),
    ),
  )
  return opt(name, list, [] as v.InferOutput<TSchema>[])
}

/** The code `parseRecord` gives a closed-list field whose value this build does not know. */
export const UNKNOWN = 'unknown'

/**
 * A closed-list field (a status, an outcome, a kind): a value outside `list` becomes `'unknown'` and is noted.
 * A later Ratchet release may add codes; the record stays readable.
 */
export function code<const TList extends readonly string[]>(name: string, list: TList) {
  return req(name, v.picklist([...list, UNKNOWN]), UNKNOWN)
}

/**
 * As `code`, for a field that may be absent or null: both read as null without a problem; a value outside
 * `list` reads as `'unknown'` and is noted.
 */
export function codeOrNull<const TList extends readonly string[]>(name: string, list: TList) {
  const schema = v.optional(v.nullable(v.picklist([...list, UNKNOWN])), null)
  return v.fallback(schema, (dataset) => {
    found?.push(`${name}: ${issueText(dataset)}`)
    return UNKNOWN
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Parse a Ratchet record with a schema built from `req`/`opt`/`code` fields. Never throws for any input: a
 * value that is not an object is read as `{}`, so every field takes its fallback. The result carries
 * `problem` (one line, each problem separated by `; `) when anything did not fit.
 */
export function parseRecord<TSchema extends v.GenericSchema>(schema: TSchema, raw: unknown): v.InferOutput<TSchema> {
  const outer = found
  const problems: string[] = []
  found = problems
  try {
    if (!isPlainObject(raw)) problems.push('the record is not a JSON object')
    // `problem` is ours to set: a record that already carries one is not believed.
    const { problem: _ignored, ...input } = isPlainObject(raw) ? raw : {}
    const result = v.safeParse(schema, input)
    if (!result.success) {
      // A schema with a field that is not lenient: a programming error, caught by the schema tests.
      throw new TypeError(`parseRecord: the schema is not lenient: ${result.issues[0]?.message ?? 'unknown issue'}`)
    }
    if (problems.length === 0) return result.output
    return { ...(result.output as object), problem: problems.join('; ') } as v.InferOutput<TSchema>
  } finally {
    found = outer
  }
}
