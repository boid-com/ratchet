import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EXIT, RatchetError, exitCodeFor, isRatchetError } from '../../src/errors.mjs'

test('RatchetError carries code, message and optional details', () => {
  const plain = new RatchetError('E_CONFIG', 'bad config')
  assert.ok(plain instanceof Error)
  assert.ok(plain instanceof RatchetError)
  assert.equal(plain.name, 'RatchetError')
  assert.equal(plain.code, 'E_CONFIG')
  assert.equal(plain.message, 'bad config')
  assert.equal('details' in plain, false, 'details is absent unless given')
  assert.match(plain.stack, /RatchetError/)

  const detailed = new RatchetError('E_NOT_FOUND', 'no such task', { id: 'T0009' })
  assert.deepEqual(detailed.details, { id: 'T0009' })
})

test('RatchetError keeps a cause and refuses a missing code', () => {
  const cause = new Error('disk')
  const wrapped = new RatchetError('E_IO', 'could not read', undefined, { cause })
  assert.equal(wrapped.cause, cause)
  assert.equal('details' in wrapped, false)
  assert.throws(() => new RatchetError('', 'x'), TypeError)
  assert.throws(() => new RatchetError(undefined, 'x'), TypeError)
  assert.throws(() => new RatchetError(42, 'x'), TypeError)
})

test('exit codes follow the CONVENTIONS table', () => {
  const cases = [
    ['E_USAGE', 3],
    ['E_CONFIG', 3],
    ['E_NOT_FOUND', 3],
    ['E_TRANSITION', 3],
    ['E_PRECONDITION', 3],
    ['E_LOCK_BUSY', 3],
    ['E_HALTED', 2],
    ['E_PAUSED', 2],
    ['E_NO', 4],
  ]
  for (const [code, exit] of cases) {
    assert.equal(exitCodeFor(new RatchetError(code, 'm')), exit, code)
  }
})

test('a code prefix covers its underscore-separated extensions', () => {
  assert.equal(exitCodeFor(new RatchetError('E_USAGE_BAD_FLAG', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_CONFIG_MISSING', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_NOT_FOUND_TASK', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_TRANSITION_ILLEGAL', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_PRECONDITION_NO_GOAL', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_LOCK_BUSY_HELD', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_HALTED_BY_HUMAN', 'm')), 2)
  assert.equal(exitCodeFor(new RatchetError('E_PAUSED_X', 'm')), 2)
  assert.equal(exitCodeFor(new RatchetError('E_NO_REJECTED', 'm')), 4)
})

test('E_NOT_FOUND is a refusal (3), never the answer no (4)', () => {
  assert.equal(exitCodeFor(new RatchetError('E_NOT_FOUND', 'm')), 3)
  assert.equal(exitCodeFor(new RatchetError('E_NOT_FOUND_ESCALATION', 'm')), 3)
})

test('a prefix does not match a longer word', () => {
  assert.equal(exitCodeFor(new RatchetError('E_NOPE', 'm')), 1)
  assert.equal(exitCodeFor(new RatchetError('E_NOTHING', 'm')), 1)
  assert.equal(exitCodeFor(new RatchetError('E_USAGES', 'm')), 1)
  assert.equal(exitCodeFor(new RatchetError('E_CONFIGURED', 'm')), 1)
  assert.equal(exitCodeFor(new RatchetError('E_HALTEDX', 'm')), 1)
})

test('anything else, and anything that is not a RatchetError, is an internal error (1)', () => {
  assert.equal(exitCodeFor(new RatchetError('E_INTERNAL', 'm')), 1)
  assert.equal(exitCodeFor(new RatchetError('E_JSON_INVALID', 'm')), 1)
  assert.equal(exitCodeFor(new RatchetError('usage', 'm')), 1)
  assert.equal(exitCodeFor(new Error('boom')), 1)
  assert.equal(exitCodeFor(new TypeError('boom')), 1)
  assert.equal(exitCodeFor(Object.assign(new Error('fake'), { code: 'E_USAGE' })), 1, 'a look-alike is not a RatchetError')
  assert.equal(exitCodeFor({ code: 'E_NO' }), 1)
  assert.equal(exitCodeFor('E_USAGE'), 1)
  assert.equal(exitCodeFor(null), 1)
  assert.equal(exitCodeFor(undefined), 1)
})

test('EXIT names the six exit statuses of the CLI', () => {
  assert.deepEqual({ ...EXIT }, { OK: 0, INTERNAL: 1, STOPPED: 2, REFUSED: 3, NO: 4, INTERRUPTED: 5 })
  assert.ok(Object.isFrozen(EXIT))
})

test('isRatchetError tests the type and, optionally, the code prefix', () => {
  const error = new RatchetError('E_CONFIG_MISSING', 'm')
  assert.equal(isRatchetError(error), true)
  assert.equal(isRatchetError(error, 'E_CONFIG'), true)
  assert.equal(isRatchetError(error, 'E_CONFIG_MISSING'), true)
  assert.equal(isRatchetError(error, 'E_CONF'), false)
  assert.equal(isRatchetError(error, 'E_USAGE'), false)
  assert.equal(isRatchetError(new Error('x')), false)
  assert.equal(isRatchetError(new Error('x'), 'E_CONFIG'), false)
})
