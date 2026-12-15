/**
 * Pure readers: the bytes of one Ratchet file in, one typed, redacted record out (ARCHITECTURE §3,
 * `ratchet/read/`). None of them touches the file system and none of them throws: a file that is not valid
 * JSON, or a record of an unexpected shape, comes back marked with `problem` (RULINGS 8).
 */
import {
  type ActivityFile,
  ActivityFileSchema,
  type DiscoveryRecord,
  DiscoveryRecordSchema,
  type LockRecord,
  LockRecordSchema,
  type NumberedRecord,
  NumberedRecordSchema,
  parseRecord,
  type QuestionDetail,
  QuestionDetailSchema,
  type RecordKind,
  type RecordSummary,
  type RequestFile,
  RequestFileSchema,
  type StateRecord,
  StateRecordSchema,
  type Task,
  TaskSchema,
  type WaitingCommand,
  WaitingCommandSchema,
} from '@ratchet-ui/shared'
import type * as v from 'valibot'
import { redactRecord } from '../../redact.ts'

export type Bytes = Buffer | Uint8Array | string

export function textOf(bytes: Bytes): string {
  return typeof bytes === 'string' ? bytes : Buffer.from(bytes).toString('utf8')
}

/** Decode JSON; strips a byte-order mark as Ratchet's `parseJson` does. */
export function decodeJson(bytes: Bytes): { ok: true; value: unknown } | { ok: false; error: string } {
  const text = textOf(bytes)
  try {
    return { ok: true, value: JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}

/** Decode, redact and leniently parse one JSON record. */
export function readJsonRecord<TSchema extends v.GenericSchema>(schema: TSchema, bytes: Bytes): v.InferOutput<TSchema> {
  const decoded = decodeJson(bytes)
  if (!decoded.ok) {
    const empty = parseRecord(schema, {}) as Record<string, unknown>
    return { ...empty, problem: `not valid JSON (${decoded.error})` } as v.InferOutput<TSchema>
  }
  return parseRecord(schema, redactRecord(decoded.value))
}

export const readTask = (bytes: Bytes): Task => readJsonRecord(TaskSchema, bytes)
export const readQuestion = (bytes: Bytes): QuestionDetail => readJsonRecord(QuestionDetailSchema, bytes)
export const readState = (bytes: Bytes): StateRecord => readJsonRecord(StateRecordSchema, bytes)
export const readLock = (bytes: Bytes): LockRecord => readJsonRecord(LockRecordSchema, bytes)
export const readActivityFile = (bytes: Bytes): ActivityFile => readJsonRecord(ActivityFileSchema, bytes)
export const readWaiting = (bytes: Bytes): WaitingCommand => readJsonRecord(WaitingCommandSchema, bytes)
export const readRequest = (bytes: Bytes): RequestFile => readJsonRecord(RequestFileSchema, bytes)
export const readDiscovery = (bytes: Bytes): DiscoveryRecord => readJsonRecord(DiscoveryRecordSchema, bytes)

/** A `PAUSE` sentinel: `{ at, by }` as `ratchet pause` writes it, or whatever a person put there. */
export function readPause(bytes: Bytes): { at: string | null; by: string | null } {
  const decoded = decodeJson(bytes)
  const value =
    decoded.ok && decoded.value !== null && typeof decoded.value === 'object'
      ? (decoded.value as Record<string, unknown>)
      : {}
  return {
    at: typeof value.at === 'string' ? value.at : null,
    by: typeof value.by === 'string' ? value.by : null,
  }
}

/** A `HALT` sentinel: `{ reason, at }`, or the text a person wrote (`serve.mjs` haltOf). */
export function readHalt(bytes: Bytes): { reason: string; at: string | null } {
  const decoded = decodeJson(bytes)
  if (decoded.ok && decoded.value !== null && typeof decoded.value === 'object') {
    const value = decoded.value as Record<string, unknown>
    if (typeof value.reason === 'string')
      return { reason: value.reason, at: typeof value.at === 'string' ? value.at : null }
  }
  const text = textOf(bytes).trim()
  return { reason: text === '' ? 'stopped by hand' : text.slice(0, 500), at: null }
}

/**
 * The summary of one numbered record. `bytes` is null for a directory without its result file: a run in
 * flight, or one that was cut short.
 */
export function summarizeRecord(kind: RecordKind, n: number, bytes: Bytes | null): RecordSummary {
  if (bytes === null) return { kind, n, at: null, running: true, result: null, summary: null, counts: {} }
  const record: NumberedRecord = readJsonRecord(NumberedRecordSchema, bytes)
  const counts: Record<string, number> = {}
  const add = (name: string, value: number | null) => {
    if (value !== null) counts[name] = value
  }
  let result: string | null
  let summary: string | null
  switch (kind) {
    case 'plan':
      result = record.result
      summary = record.detail
      add('admitted', record.admitted)
      add('rejected', record.rejected)
      break
    case 'manager':
      result = record.state
      summary = record.summary
      break
    case 'audit':
      result = record.result ?? record.verdict
      summary = record.verdict
      break
    case 'canary':
      result = record.detail
      summary =
        record.passed === null
          ? null
          : record.passed
            ? 'the reviewer caught the planted mistake'
            : 'the reviewer missed the planted mistake'
      break
    case 'batch':
      result = record.result
      summary =
        record.culprit === null ? null : `took back out ${record.reverted.join(', ')} (culprit ${record.culprit})`
      add('reverted', record.reverted.length)
      break
  }
  return { kind, n, at: record.at, running: false, result, summary, counts }
}
