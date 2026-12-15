/**
 * A decoded record must be an object, excluding null and arrays. Individual readers
 * still validate their own fields before trusting a record.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * A configuration section or journal payload can come from caller code, before JSON encoding.
 * Only ordinary records and dictionaries with no prototype are valid at those boundaries.
 * @param {unknown} value
 * @returns {boolean}
 */
export function isPlainObject(value) {
  if (!isObject(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
