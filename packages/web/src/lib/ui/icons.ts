/**
 * Every icon of the interface, as stroke paths on a 24 × 24 grid (UX §4: inline SVG from one file).
 * Drawn for this project; `Icon.svelte` renders them with `currentColor`.
 */

function circle(cx: number, cy: number, r: number): string {
  return `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`
}

export const ICONS = {
  logo: ['M3 14V7l6-4h7l5 5v7l-6 6H8', 'M4 21 17 8m-8 0h8v8'],
  message: ['M4 4h16v13H10l-6 4V4z', 'M8 9h8m-8 4h5'],
  edit: ['M4 20l1-5L17 3l4 4L9 19z', 'm14 6 4 4'],
  forward: ['M4 12h16m-6-6 6 6-6 6'],
  now: ['M3 12h4l3-7 4 14 3-7h4'],
  work: [circle(5, 6, 2), circle(5, 18, 2), circle(19, 12, 2), 'M7 6c5 0 5 6 10 6', 'M7 18c5 0 5-6 10-6'],
  agents: [circle(12, 8, 4), 'M4 21c0-4.4 3.6-7 8-7s8 2.6 8 7'],
  review: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', circle(12, 12, 3)],
  steer: [circle(12, 12, 9), 'M15.5 8.5l-2 5-5 2 2-5z'],
  activity: ['M9 6h12', 'M9 12h12', 'M9 18h12', 'M4 6h.01', 'M4 12h.01', 'M4 18h.01'],
  settings: ['M4 7h9', 'M17 7h3', 'M4 17h3', 'M11 17h9', circle(15, 7, 2), circle(9, 17, 2)],
  projects: ['M3 6.5h6l2 2h10V19H3z'],
  sun: [
    circle(12, 12, 4),
    'M12 2v2',
    'M12 20v2',
    'M2 12h2',
    'M20 12h2',
    'M4.9 4.9l1.4 1.4',
    'M17.7 17.7l1.4 1.4',
    'M4.9 19.1l1.4-1.4',
    'M17.7 6.3l1.4-1.4',
  ],
  moon: ['M20.5 13.5A8.5 8.5 0 1 1 10.5 3.5a6.5 6.5 0 0 0 10 10z'],
  chevronDown: ['M6 9l6 6 6-6'],
  chevronRight: ['M9 6l6 6-6 6'],
  chevronLeft: ['M15 6l-6 6 6 6'],
  close: ['M6 6l12 12', 'M18 6L6 18'],
  check: ['M5 12.5l4.5 4.5L19 7.5'],
  alert: ['M12 3.5l9.5 16.5h-19z', 'M12 10v4.5', 'M12 17.5v.01'],
  info: [circle(12, 12, 9), 'M12 11v6', 'M12 7.5v.01'],
  question: [circle(12, 12, 9), 'M9.6 9.3a2.5 2.5 0 1 1 3.4 2.3c-.6.3-1 .8-1 1.5v.4', 'M12 17v.01'],
  search: [circle(11, 11, 7), 'M20 20l-4-4'],
  external: ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v6H4V6h6'],
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  pause: ['M8 5v14', 'M16 5v14'],
  play: ['M7 5l12 7-12 7z'],
  stop: ['M6 6h12v12H6z'],
  refresh: ['M20 12a8 8 0 1 1-2.3-5.7', 'M20 4v5h-5'],
  copy: ['M9 9h11v11H9z', 'M5 15H4V4h11v1'],
  panel: ['M3 4h18v16H3z', 'M15 4v16'],
  plus: ['M12 5v14', 'M5 12h14'],
  terminal: ['M4 6l6 6-6 6', 'M12 18h8'],
  clock: [circle(12, 12, 9), 'M12 7v5l3 2'],
  bell: ['M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z', 'M10 21h4'],
  eye: ['M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z', circle(12, 12, 3)],
  link: ['M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1', 'M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1'],
} as const satisfies Record<string, readonly string[]>

export type IconName = keyof typeof ICONS
