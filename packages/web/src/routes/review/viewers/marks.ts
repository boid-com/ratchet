/** What a viewer shows of feedback on its preview: areas of an image and moments of a video (REV-5). */
import type { Tone } from '../../../lib/ui/tone.ts'

/** An area of an image as fractions of its width and height. */
export interface Region {
  x: number
  y: number
  width: number
  height: number
}

/** A feedback item on an area of an image, saying where it has got to. */
export interface Pin {
  id: string
  region: Region
  label: string
  tone: Tone
}

/** A feedback item at a moment of a video or audio preview. */
export interface Marker {
  id: string
  time: number
  label: string
  tone: Tone
}
