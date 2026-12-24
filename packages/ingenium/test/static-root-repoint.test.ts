import { describe, it, expect, afterAll } from 'vitest'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ingenium } from '../src/index.ts'

// `current -> releases/1` is re-pointed at `releases/2` by a deploy. The real
// path of the root was resolved once and kept, so every file then looked like
// an escape from the old release and was refused until the process restarted.

let base = ''
let canSymlink = false
try {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'ingenium-root-repoint-'))
  for (const release of ['1', '2']) {
    fs.mkdirSync(path.join(base, 'releases', release, 'public'), { recursive: true })
    fs.writeFileSync(path.join(base, 'releases', release, 'public', 'app.js'), `release ${release}`)
  }
  fs.symlinkSync(path.join(base, 'releases', '1'), path.join(base, 'current'), 'junction')
  canSymlink = true
} catch {
  canSymlink = false
}

afterAll(() => {
  if (base) fs.rmSync(base, { recursive: true, force: true })
})

describe.skipIf(!canSymlink)('static: the root is a symlink that a deploy re-points', () => {
  it('serves the new release without a restart', async () => {
    const app = ingenium()
    app.use(ingenium.static(path.join(base, 'current', 'public')))
    const before = await app.inject({ url: '/app.js' })
    expect([before.status, before.body]).toEqual([200, 'release 1'])

    fs.rmSync(path.join(base, 'current'))
    fs.symlinkSync(path.join(base, 'releases', '2'), path.join(base, 'current'), 'junction')

    for (let i = 0; i < 2; i++) {
      const after = await app.inject({ url: '/app.js' })
      expect([after.status, after.body]).toEqual([200, 'release 2'])
    }
  })

  it('serves a root that is created after the middleware', async () => {
    const late = path.join(base, 'late')
    const app = ingenium()
    app.use(ingenium.static(path.join(late, 'public')))
    expect((await app.inject({ url: '/app.js' })).status).toBe(404)
    fs.symlinkSync(path.join(base, 'releases', '2'), late, 'junction')
    const res = await app.inject({ url: '/app.js' })
    expect([res.status, res.body]).toEqual([200, 'release 2'])
  })
})
