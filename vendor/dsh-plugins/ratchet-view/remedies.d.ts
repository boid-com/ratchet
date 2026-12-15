/** Types of `remedies.js`, for the sandbox test that runs every remedy, as printed, through the real Ratchet. */
export interface Run {
  repo: string | null
  halted: { reason: string; at?: string } | null
  integration: string | null
  /** The tip Ratchet sealed; differs from `integration` exactly when state.json was edited to move it. Null: unknown. */
  sealedIntegration?: string | null
  capabilities: readonly string[] | null
  /** The project's own Ratchet command line, as the UI server composes it; null when not known. */
  ratchet: { argv: readonly string[]; line: string } | null
}
export type Kind = 'config' | 'task' | 'question' | 'decisions' | 'lessons' | 'goal' | 'notes' | 'other' | 'branch' | 'foreign'
export interface Remedy {
  words: readonly string[]
  note: string
  needs: string | null
  whileStopped: boolean
  /** It restarts the run (`unhalt`): not named where a way out names that step. */
  restarts: boolean
}
export interface Step {
  run: 'git' | 'ratchet'
  words: readonly string[]
  why: string
}
export declare const UNKNOWN_RUN: Readonly<Run>
export declare const UNKNOWN_LINE: string
export declare const REMEDIES: Readonly<Record<Kind, readonly Remedy[]>>
export declare function kindOf(rest: string): Kind
export declare function remediesFor(kind: Kind, run?: Run): Remedy[]
export declare function outsideChanges(run: Run): { branches: string[]; files: string[] } | null
export interface WayOut {
  by: 'restore' | 'trust' | 'outside'
  branch: string | null
  files: string[]
  steps: Step[]
  notes: string[]
  instead: Step[] | null
}
export declare function wayOut(run: Run, now?: Date): WayOut | null
export declare function commandOf(step: Pick<Step, 'run' | 'words'>, run: Run): string
export declare function wayOutLines(run: Run, now?: Date): string[]
export declare function trustIsTheWayOut(run: Run): boolean
export declare function lineNotKnown(run: Run): string[]
export declare function remedyLines(kind: Kind, run?: Run): string[]
export declare function changeLines(kind: Kind, run: Run, intro: string, now?: Date): string[]
