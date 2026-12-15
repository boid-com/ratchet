/** Types the kit components take as props; kept here so views can import them without a component. */

export interface Tab {
  id: string
  label: string
  count?: number | undefined
}

export interface MenuItem {
  id: string
  label: string
  /** Run when chosen. Either this or `href`. */
  onselect?: (() => void) | undefined
  href?: string | undefined
  danger?: boolean | undefined
  disabled?: boolean | undefined
  /** Dim words after the label ("observe-only"). */
  hint?: string | undefined
}

export interface Column<Row> {
  id: string
  label: string
  /** Makes the column sortable by this value. */
  value?: ((row: Row) => string | number | null) | undefined
  align?: 'start' | 'end' | undefined
  /** CSS width, e.g. `8rem` or `30%`. */
  width?: string | undefined
  /** Hide the column below this viewport width, for phones and narrow windows. */
  hideBelow?: 700 | 1100 | undefined
}

export interface Sort {
  id: string
  dir: 'asc' | 'desc'
}
