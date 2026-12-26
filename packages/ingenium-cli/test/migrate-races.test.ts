// A folder of the project that is swapped for a symbolic link while the
// command runs. Each test lets every check pass and makes the swap at the last
// possible moment, inside the system call that follows, which is what a second
// process would have to hit.
//
// What these show: no content is read from, and none is written to, a place
// outside the target. What they do not show: that the race is closed. It is
// not (see openInside in src/migrate/index.ts).

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  constants,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { basename, join } from 'node:path'

import { makeWorkDir, runMigrate } from './migrate-harness.ts'

const APP =
  "const express = require('express')\nconst app = express()\napp.get('/', (req, res) => res.json({}))\napp.listen(3000)\n"
const SECRET =
  "const express = require('express')\nconst app = express()\napp.get('/SECRET-ROUTE', (req, res) => res.json({}))\n"

let work: string
let serial = 0
const realOpen = fsp.open
const realReaddir = fsp.readdir

beforeAll(() => {
  work = makeWorkDir()
})
afterEach(() => {
  fsp.open = realOpen
  fsp.readdir = realReaddir
  syncBuiltinESMExports()
})
afterAll(() => {
  rmSync(work, { recursive: true, force: true, maxRetries: 5 })
})

function project(): { proj: string; outside: string; swap: () => void } {
  const base = join(work, `race-${++serial}`)
  const proj = join(base, 'proj')
  const outside = join(base, 'outside')
  mkdirSync(join(proj, 'src'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(proj, 'package.json'), '{ "name": "p", "dependencies": { "express": "^4.0.0" } }\n')
  writeFileSync(join(proj, 'src', 'app.js'), APP)
  return {
    proj,
    outside,
    swap: () => {
      renameSync(join(proj, 'src'), join(proj, 'src.real'))
      symlinkSync(outside, join(proj, 'src'), 'dir')
    },
  }
}

/** Runs `swap` once, at the first open() that `when` picks, before that open happens. */
function swapAtOpen(when: (path: string, flags: number) => boolean, swap: () => void): () => boolean {
  let fired = false
  fsp.open = (async (path: unknown, flags: unknown, ...rest: unknown[]) => {
    if (!fired && typeof path === 'string' && typeof flags === 'number' && when(path, flags)) {
      fired = true
      swap()
    }
    return (realOpen as (...args: unknown[]) => Promise<unknown>)(path, flags, ...rest)
  }) as typeof fsp.open
  syncBuiltinESMExports()
  return () => fired
}

const symlinks = process.platform === 'win32' ? describe.skip : describe

symlinks('migrate: a folder swapped for a link while the command runs', () => {
  it('creates no bridge outside the target', async () => {
    const { proj, outside, swap } = project()
    writeFileSync(join(outside, 'app.js'), '// outside\n')
    const fired = swapAtOpen(
      (path, flags) => basename(path) === 'express-bridge.cjs' && (flags & constants.O_CREAT) !== 0,
      swap,
    )
    await expect(runMigrate(proj, true)).rejects.toThrow('symbolic link')
    expect(fired()).toBe(true)
    // The empty file that O_CREAT made through the link is gone again, and nothing else changed.
    expect(readdirSync(outside)).toEqual(['app.js'])
    expect(readFileSync(join(outside, 'app.js'), 'utf8')).toBe('// outside\n')
  })

  it('does not write to a file outside, even one with the same name and the same text', async () => {
    const { proj, outside, swap } = project()
    writeFileSync(join(outside, 'app.js'), APP)
    const fired = swapAtOpen(
      (path, flags) => basename(path) === 'app.js' && (flags & constants.O_RDWR) !== 0,
      swap,
    )
    await expect(runMigrate(proj, true)).rejects.toThrow('symbolic link')
    expect(fired()).toBe(true)
    expect(readFileSync(join(outside, 'app.js'), 'utf8')).toBe(APP)
    expect(readdirSync(outside)).toEqual(['app.js'])
  })

  it('does not read a file outside', async () => {
    const { proj, outside, swap } = project()
    writeFileSync(join(outside, 'app.js'), SECRET)
    const fired = swapAtOpen(
      (path, flags) => basename(path) === 'app.js' && (flags & (constants.O_RDWR | constants.O_WRONLY)) === 0,
      swap,
    )
    const { output } = await runMigrate(proj, false)
    expect(fired()).toBe(true)
    expect(output).not.toContain('SECRET-ROUTE')
    expect(output).toContain('not read')
    expect(readFileSync(join(outside, 'app.js'), 'utf8')).toBe(SECRET)
  })

  it('does not list a folder that became a link after its parent was listed', async () => {
    const { proj, outside, swap } = project()
    writeFileSync(join(outside, 'app.js'), SECRET)
    let fired = false
    fsp.readdir = (async (path: unknown, ...rest: unknown[]) => {
      const entries = await (realReaddir as (...args: unknown[]) => Promise<unknown>)(path, ...rest)
      // The root has been listed, with src/ as a folder. Now it is a link.
      if (!fired && path === proj) {
        fired = true
        swap()
      }
      return entries
    }) as typeof fsp.readdir
    syncBuiltinESMExports()
    const { output } = await runMigrate(proj, false)
    expect(fired).toBe(true)
    expect(output).not.toContain('SECRET-ROUTE')
    expect(output).toContain('skipped src: symbolic link, not followed')
  })
})
