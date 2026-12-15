/**
 * The state colours of UX §3. A tone is always shown together with a word or an icon, never alone.
 *
 * ok: accepted, done, passing · run: running now · wait: ready, queued, in review ·
 * warn: needs attention, repeated tries, held · bad: failed, stopped, killed · mute: withdrawn, idle.
 */
export type Tone = 'ok' | 'run' | 'wait' | 'warn' | 'bad' | 'mute'

export const TONES: readonly Tone[] = ['ok', 'run', 'wait', 'warn', 'bad', 'mute']
