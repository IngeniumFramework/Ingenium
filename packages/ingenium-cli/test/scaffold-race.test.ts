// A link that appears between the scaffolder's check and its write. The window
// is a few microseconds wide, so these tests open it on purpose: `lstat` is
// wrapped, and right after it has answered for a chosen path the test swaps a
// symbolic link into place, as a second process in the same folder could.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const hook = vi.hoisted(() => ({ afterLstat: undefined as ((path: string) => void) | undefined }))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = async (path: string) => {
    try {
      return await actual.lstat(path)
    } finally {
      hook.afterLstat?.(String(path))
    }
  }
  return { ...actual, lstat, default: { ...actual, lstat } }
})

import { scaffold } from '../src/scaffold.ts'

let dir: string
let outside: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ingenium-scaffold-race-'))
  outside = join(dir, 'outside')
  mkdirSync(outside)
})

afterEach(() => {
  hook.afterLstat = undefined
  rmSync(dir, { recursive: true, force: true })
})

/** Runs `swap` once, right after `lstat` has answered for `path`. */
function swapAfterCheck(path: string, swap: () => void): void {
  hook.afterLstat = (seen) => {
    if (seen !== path) return
    hook.afterLstat = undefined
    swap()
  }
}

// Creating symlinks needs elevated rights on Windows, which also has no O_NOFOLLOW.
describe.skipIf(process.platform === 'win32')('scaffold, when a link appears after the check', () => {
  it('--force does not follow a link swapped in for a template file', async () => {
    const target = join(dir, 'app')
    mkdirSync(target)
    writeFileSync(join(target, 'README.md'), 'mine')
    writeFileSync(join(outside, 'victim.md'), 'victim')
    swapAfterCheck(join(target, 'README.md'), () => {
      rmSync(join(target, 'README.md'))
      symlinkSync(join(outside, 'victim.md'), join(target, 'README.md'))
    })

    await expect(
      scaffold(target, 'minimal', { projectName: 'app', ingeniumVersion: '1.2.3', force: true }),
    ).rejects.toThrow('refusing to write through a symbolic link')
    expect(hook.afterLstat).toBeUndefined()
    expect(readFileSync(join(outside, 'victim.md'), 'utf8')).toBe('victim')
  })

  it('does not write through a link swapped in for the target itself', async () => {
    const target = join(dir, 'app')
    swapAfterCheck(target, () => symlinkSync(outside, target))

    await expect(
      scaffold(target, 'minimal', { projectName: 'app', ingeniumVersion: '1.2.3' }),
    ).rejects.toThrow('refusing to write through a symbolic link')
    expect(hook.afterLstat).toBeUndefined()
    expect(readdirSync(outside)).toEqual([])
  })

  it('does not write through a link swapped in for the @scope folder', async () => {
    const target = join(dir, '@acme', 'app')
    swapAfterCheck(join(dir, '@acme'), () => symlinkSync(outside, join(dir, '@acme')))

    await expect(
      scaffold(target, 'minimal', { projectName: '@acme/app', ingeniumVersion: '1.2.3', root: dir }),
    ).rejects.toThrow('refusing to write through a symbolic link')
    expect(hook.afterLstat).toBeUndefined()
    // `mkdir` ran before the second look, so the empty folder exists; no file does.
    expect(readdirSync(outside)).toEqual(['app'])
    expect(readdirSync(join(outside, 'app'))).toEqual([])
  })
})
