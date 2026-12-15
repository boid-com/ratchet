/** Types of the part of `guard.js` that the end-to-end test drives. */
import type { Run } from './remedies.js'

export declare function checkOperatorCall(
  name: string,
  args: unknown,
  options?: { link?: (page: string, id?: string) => string | null; run?: Run },
): { allow: true } | { allow: false; message: string }
