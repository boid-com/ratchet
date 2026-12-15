import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createProjectFiles, OutsideRootsError } from '../src/fs/readonly.ts'

const SOURCE = readFileSync(join(import.meta.dirname, '..', 'src', 'fs', 'readonly.ts'), 'utf8')

describe('WP A2.5: the read-only file layer cannot write', () => {
  it('imports only read operations from the file system', () => {
    const imports = [...SOURCE.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'(node:[^']+)'/g)]
    const fsNames = imports
      .filter(([, , module]) => module === 'node:fs' || module === 'node:fs/promises')
      .flatMap(([, names]) =>
        (names ?? '')
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean),
      )
    expect(fsNames.sort()).toEqual(['open', 'readFile', 'readdir', 'realpath', 'stat'])
    expect(SOURCE).not.toMatch(/import\s+\*\s+as\s+\w+\s+from\s+'node:fs/)
    expect(SOURCE).not.toMatch(/require\(/)
    expect(SOURCE).not.toMatch(
      /\b(?:writeFile|appendFile|rename|unlink|rm|rmdir|mkdir|chmod|chown|copyFile|truncate|symlink|utimes)\w*\s*\(/,
    )
    // Files are opened for reading only.
    expect([...SOURCE.matchAll(/\bopen\(([^)]*)\)/g)].map(([, args]) => args)).toEqual([
      "path: string, flags: 'r'",
      'path, flags',
      "target, 'r'",
    ])
    // The only flags the interface admits are 'r'.
    expect(SOURCE).toMatch(/open\(path: string, flags: 'r'\)/)
  })
})

describe('the read-only file layer', () => {
  let root: string
  let project: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ratchet-ui-ro-'))
    project = join(root, 'project')
    mkdirSync(join(project, 'tasks'), { recursive: true })
    writeFileSync(join(project, 'tasks', 'T1.json'), '{"id":"T1"}')
    writeFileSync(join(root, 'outside.txt'), 'secret')
    symlinkSync(join(root, 'outside.txt'), join(project, 'escape.txt'))
  })
  afterEach(() => {
    chmodSync(project, 0o755)
    chmodSync(join(project, 'tasks'), 0o755)
    rmSync(root, { recursive: true, force: true })
  })

  it('reads, lists and stats under its roots, in a tree nobody may write', async () => {
    chmodSync(join(project, 'tasks'), 0o555)
    chmodSync(project, 0o555)
    const files = await createProjectFiles([project])
    expect(await files.readText(join(project, 'tasks', 'T1.json'))).toBe('{"id":"T1"}')
    expect(await files.list(join(project, 'tasks'))).toEqual(['T1.json'])
    expect(await files.stat(join(project, 'tasks', 'T1.json'))).toMatchObject({ size: 11, isFile: true })
    expect((await files.readRange(join(project, 'tasks', 'T1.json'), 1, 5))?.toString()).toBe('"id"')
    expect((await files.readTail(join(project, 'tasks', 'T1.json'), 7))?.bytes.toString()).toBe('T1"}')
  })

  it('reads a missing file or directory as null', async () => {
    const files = await createProjectFiles([project])
    expect(await files.read(join(project, 'lock'))).toBeNull()
    expect(await files.list(join(project, 'waiting'))).toBeNull()
    expect(await files.stat(join(project, 'tasks', 'T9.json'))).toBeNull()
    expect(await files.readTail(join(project, 'journal', 'journal.jsonl'), 0)).toBeNull()
  })

  it('refuses paths outside its roots, also through a symbolic link', async () => {
    const files = await createProjectFiles([project])
    await expect(files.read(join(root, 'outside.txt'))).rejects.toBeInstanceOf(OutsideRootsError)
    await expect(files.read(join(project, '..', 'outside.txt'))).rejects.toBeInstanceOf(OutsideRootsError)
    await expect(files.read(join(project, 'escape.txt'))).rejects.toBeInstanceOf(OutsideRootsError)
  })
})
