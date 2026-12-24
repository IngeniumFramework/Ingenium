import { describe, it, expect } from 'vitest'
import { ingenium } from '../src/index.ts'
import type { StaticOptions } from '../src/static/types.ts'

// An option compared with `=== 'deny'` treats every other value as the most
// permissive one. `dotfiles: 'Deny'` or `dotfiles: false` then serves `.env`.
describe('static: enumerated options are checked at construction', () => {
  const make = (opts: unknown) => () => ingenium.static('.', opts as StaticOptions)

  it.each([
    ['dotfiles', 'Deny'],
    ['dotfiles', false],
    ['dotfiles', true],
    ['dotfiles', ''],
    ['symlinks', 'Allow'],
    ['symlinks', 'follow'],
    ['symlinks', false],
    ['index', true],
    ['index', 0],
    ['extensions', 'html'],
    ['extensions', [null]],
    ['prefix', 5],
  ])('%s: %j throws a TypeError', (name, value) => {
    expect(make({ [name]: value })).toThrow(TypeError)
    expect(make({ [name]: value })).toThrow(new RegExp(`ingenium\\.static: \`${name}\``))
  })

  it.each([
    {},
    { dotfiles: 'allow' },
    { dotfiles: 'deny' },
    { dotfiles: 'ignore' },
    { symlinks: 'allow' },
    { symlinks: 'deny' },
    { index: false },
    { index: 'home.html' },
    { extensions: ['html', '.htm'] },
    { prefix: '/assets' },
    { dotfiles: undefined, symlinks: undefined, index: undefined, extensions: undefined, prefix: undefined },
    // `null` has always meant "not set" here, as it does for `??`.
    { dotfiles: null, symlinks: null },
  ])('%j is accepted', (opts) => {
    expect(make(opts)).not.toThrow()
  })
})

describe('csrf: `storage` is checked at construction', () => {
  it.each(['Session', 'cookies', '', false])('%j throws a TypeError', (storage) => {
    expect(() => ingenium.csrf({ secret: 'x'.repeat(32), storage: storage as never })).toThrow(TypeError)
  })
  it('accepts both modes', () => {
    expect(() => ingenium.csrf({ secret: 'x'.repeat(32), storage: 'cookie' })).not.toThrow()
    expect(() => ingenium.csrf({ storage: 'session' })).not.toThrow()
  })
})
