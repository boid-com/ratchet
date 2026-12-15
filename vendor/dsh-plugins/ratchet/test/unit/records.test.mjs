import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isObject, isPlainObject } from '../../src/records.mjs'

test('decoded records exclude null, arrays and primitives', () => {
  for (const value of [null, undefined, true, 1, 'value', [], () => {}]) {
    assert.equal(isObject(value), false)
    assert.equal(isPlainObject(value), false)
  }
})

test('caller-supplied config and journal records also exclude instance prototypes', () => {
  for (const value of [{}, Object.create(null), JSON.parse('{"value":1}')]) {
    assert.equal(isObject(value), true)
    assert.equal(isPlainObject(value), true)
  }
  for (const value of [new Map(), Object.create({ inherited: true })]) {
    assert.equal(isObject(value), true)
    assert.equal(isPlainObject(value), false)
  }
})
