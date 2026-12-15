/**
 * How much of a card the map draws at the current zoom (WRK-1): the whole work fits on one screen only if a
 * task can be drawn small. Far: a tile coloured by state with its glyph; mid: the glyph and the id; full: the
 * card. Decided by the card's width on screen, so text is never drawn too small to read.
 */
import { NODE_SIZE } from './layout.ts'

export type Tier = 'far' | 'mid' | 'full'

/** Below this many pixels of card width there is no room for an id. */
const ID_ROOM = 56
/** From this many pixels of card width the full card's text is at least 10 px. */
const CARD_ROOM = 128

export function tierOf(zoom: number): Tier {
  const width = NODE_SIZE.task.width * zoom
  return width < ID_ROOM ? 'far' : width < CARD_ROOM ? 'mid' : 'full'
}

/** The smallest zoom that shows full cards. */
export const FULL_ZOOM = CARD_ROOM / NODE_SIZE.task.width

/** The map's current tier, given by `MapView` to every card through context. */
export interface Scale {
  readonly tier: Tier
}

export const SCALE_KEY = Symbol('work-map-scale')
