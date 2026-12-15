import { ACTION_PARAMS, type ActionName } from '@ratchet-ui/shared'

/** A free-text parameter of an action: an answer, a reason, a note. */
export interface TextField {
  key: string
  /** Characters the action allows. */
  max: number
}

/** The parts of a valibot schema read here (the catalogue in `@ratchet-ui/shared` is the one source). */
interface SchemaNode {
  type: string
  entries?: Record<string, SchemaNode>
  wrapped?: SchemaNode
  pipe?: readonly { type: string; requirement?: unknown }[]
}

/**
 * The free-text parameters of an action, read from its schema: a string with a length limit and no
 * pattern. Ids, hashes, choices and numbers are left out; they name what the command acts on, which an
 * edit of a waiting command does not change (NOW-7).
 */
export function textFields(action: ActionName): TextField[] {
  const schema = ACTION_PARAMS[action] as unknown as SchemaNode
  if (schema.type !== 'strict_object' || schema.entries === undefined) return []
  const fields: TextField[] = []
  for (const [key, entry] of Object.entries(schema.entries)) {
    const node = entry.type === 'optional' && entry.wrapped !== undefined ? entry.wrapped : entry
    if (node.type !== 'string' || node.pipe === undefined) continue
    if (node.pipe.some((step) => step.type === 'regex')) continue
    const limit = node.pipe.find((step) => step.type === 'max_length')?.requirement
    if (typeof limit === 'number') fields.push({ key, max: limit })
  }
  return fields
}

/** What each free-text parameter is called on the page. */
const FIELD_WORDS: Readonly<Record<string, string>> = {
  answer: 'Your answer',
  reason: 'Your reason',
  text: 'Text',
  note: 'Note for the manager',
  feedback: 'Feedback',
  confirmation: 'Confirmation',
  title: 'Title',
  goal: 'Goal',
  check: 'Check',
}

export function fieldWords(key: string): string {
  return FIELD_WORDS[key] ?? key
}
