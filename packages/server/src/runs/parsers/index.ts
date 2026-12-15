/**
 * One parser per transcript source (ARCHITECTURE §6). Each is pure: the bytes of the source from
 * `cursor.offset` to its current end in, events and the next cursor out. Cursors are plain JSON, so a
 * follower can keep one per run and resume after a restart without re-reading what it has seen.
 */
import type { SourceKind } from '@ratchet-ui/shared'
import { type ClaudeCursor, initialClaudeCursor, parseClaudeJsonl, parseClaudeStream } from './claude.ts'
import {
  type CodexCursor,
  initialCodexCursor,
  initialPlainTextCursor,
  parseCodexExecText,
  parsePlainText,
} from './codex-exec-text.ts'
import type { ParseContext, ParseOptions, ParseResult } from './common.ts'
import { type DshJsonCursor, initialDshJsonCursor, parseDshJson } from './dsh-json.ts'
import { type DshSessionCursor, initialDshSessionCursor, parseDshSession } from './dsh-session.ts'

export type { ParseContext, ParseOptions, ParseResult } from './common.ts'

/** What every cursor has: the bytes of the source consumed and the position of the next record. */
export interface Cursor {
  offset: number
  seq: number
}

export interface SourceParser<C extends Cursor> {
  initial(): C
  parse(bytes: Uint8Array, cursor: C, ctx: ParseContext, options?: ParseOptions): ParseResult<C>
}

type CursorOf = {
  'dsh-session': DshSessionCursor
  'dsh-json': DshJsonCursor
  'claude-stream': ClaudeCursor
  'claude-jsonl': ClaudeCursor
  'codex-exec-text': CodexCursor
  'plain-text': CodexCursor
}

/** The sources read from files. (`console` events come from this server's own console sessions.) */
export type FileSourceKind = Exclude<SourceKind, 'console'>

export const PARSERS: { [K in FileSourceKind]: SourceParser<CursorOf[K]> } = {
  'dsh-session': { initial: initialDshSessionCursor, parse: parseDshSession },
  'dsh-json': { initial: initialDshJsonCursor, parse: parseDshJson },
  'claude-stream': { initial: initialClaudeCursor, parse: parseClaudeStream },
  'claude-jsonl': { initial: initialClaudeCursor, parse: parseClaudeJsonl },
  'codex-exec-text': { initial: initialCodexCursor, parse: parseCodexExecText },
  'plain-text': { initial: initialPlainTextCursor, parse: parsePlainText },
}
