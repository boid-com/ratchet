/**
 * FLOW.md F6.4: what a look keeps of what its command wrote.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MAX_LOOK_BYTES, MAX_LOOK_FILES, isImage, pickLookFiles, readLookFile } from '../../src/look.mjs'

const dirs = []
after(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ratchet-look-'))
  dirs.push(dir)
  return dir
}

test('a look keeps plain image and clip files at the top of its directory, at most 12 of at most 8 MB, first by name', () => {
  const dir = scratch()
  for (let i = 0; i < MAX_LOOK_FILES + 2; i++) writeFileSync(join(dir, `shot-${String(i).padStart(2, '0')}.png`), 'x')
  writeFileSync(join(dir, 'a-clip.webm'), 'x')
  writeFileSync(join(dir, 'notes.txt'), 'x')
  writeFileSync(join(dir, '.hidden.png'), 'x')
  writeFileSync(join(dir, 'huge.jpg'), Buffer.alloc(MAX_LOOK_BYTES + 1))
  mkdirSync(join(dir, 'nested.png'))
  symlinkSync('/etc/passwd', join(dir, 'link.png'))
  const { kept, skipped } = pickLookFiles(dir)
  assert.equal(kept.length, MAX_LOOK_FILES)
  assert.deepEqual(kept.slice(0, 2), ['a-clip.webm', 'shot-00.png'])
  assert.ok(!kept.includes('notes.txt') && !kept.includes('.hidden.png') && !kept.includes('huge.jpg') && !kept.includes('nested.png') && !kept.includes('link.png'))
  // 14 shots + clip = 15 that fit, 12 kept: 3 over the count; and notes, hidden, huge, nested, link.
  assert.equal(skipped, 3 + 5)
})

test('a kept file is read through one descriptor that never follows a link', () => {
  const dir = scratch()
  writeFileSync(join(dir, 'shot.png'), 'pixels')
  writeFileSync(join(dir, 'secret.txt'), 'not for the evidence')
  symlinkSync(join(dir, 'secret.txt'), join(dir, 'swapped.png'))
  mkdirSync(join(dir, 'folder.png'))
  writeFileSync(join(dir, 'big.png'), Buffer.alloc(64))
  assert.equal(readLookFile(join(dir, 'shot.png'), MAX_LOOK_BYTES)?.toString(), 'pixels')
  assert.equal(readLookFile(join(dir, 'swapped.png'), MAX_LOOK_BYTES), null, 'a link is never followed')
  assert.equal(readLookFile(join(dir, 'folder.png'), MAX_LOOK_BYTES), null)
  assert.equal(readLookFile(join(dir, 'big.png'), 63), null, 'over the bound')
  assert.equal(readLookFile(join(dir, 'missing.png'), MAX_LOOK_BYTES), null)
})

test('only images are shown to a reviewer; a clip is kept for the owner', () => {
  assert.equal(isImage('wide-dark.PNG'), true)
  assert.equal(isImage('frame.webp'), true)
  assert.equal(isImage('run.mp4'), false)
  assert.equal(isImage('noext'), false)
})
