import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  existsSync,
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
import { scaffold, validateProjectName, type TemplateName } from '../src/scaffold.ts'

const TEMPLATES: TemplateName[] = ['default', 'minimal', 'bun']

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ingenium-scaffold-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('validateProjectName', () => {
  it.each(['my-api', 'api2', 'a.b_c', '@acme/my-api'])('accepts %s', (name) => {
    expect(validateProjectName(name)).toBeUndefined()
  })

  it.each([
    '', '.', '..', '../x', '../../etc', '/tmp/x', 'a/b', 'a\\b', 'C:\\x', '@acme/../x', '@/x',
    'MyApi', 'my api', '-x', '.hidden', '_x', 'a"b', "a'b", 'a\nb', '$&', '$(id)', 'a;b', '`id`',
    'node_modules', 'x'.repeat(215),
  ])('rejects %j', (name) => {
    expect(validateProjectName(name)).toBeTypeOf('string')
  })

  it('suggests a usable spelling', () => {
    expect(validateProjectName('My Api')).toContain('(try "my-api")')
  })
})

describe('scaffold', () => {
  it('validates the name before touching the disk', async () => {
    const target = join(dir, 'out')
    await expect(
      scaffold(target, 'default', { projectName: 'a","x":"', ingeniumVersion: '1.2.3' }),
    ).rejects.toThrow('invalid project name')
    expect(existsSync(target)).toBe(false)
  })

  it('refuses a project named like one of its own dependencies', async () => {
    for (const name of ['ingenium', 'typescript']) {
      await expect(
        scaffold(join(dir, name), 'default', { projectName: name, ingeniumVersion: '1.2.3' }),
      ).rejects.toThrow('also a dependency')
    }
  })

  it.each(TEMPLATES)('%s: pins ingenium packages to the given version', async (template) => {
    const target = join(dir, 'out')
    await scaffold(target, template, { projectName: 'out', ingeniumVersion: '1.2.3' })
    const pkg = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8')) as {
      dependencies: Record<string, string>
    }
    for (const [name, range] of Object.entries(pkg.dependencies)) {
      expect(`${name}@${range}`).toBe(`${name}@~1.2.3`)
    }
    expect(pkg.dependencies.ingenium).toBeDefined()
  })

  it.each(TEMPLATES)('%s: leaves no placeholder behind and ignores .env files', async (template) => {
    const target = join(dir, 'out')
    await scaffold(target, template, { projectName: 'out', ingeniumVersion: '1.2.3' })
    for (const f of readdirSync(target, { recursive: true, withFileTypes: true })) {
      if (!f.isFile()) continue
      const text = readFileSync(join(f.parentPath, f.name), 'utf8')
      expect(text).not.toMatch(/\$\{(NAME|INGENIUM_VERSION)\}/)
    }
    expect(readFileSync(join(target, '.gitignore'), 'utf8').split('\n')).toContain('.env')
  })

  it('--force replaces template files and keeps the others', async () => {
    const target = join(dir, 'out')
    mkdirSync(target)
    writeFileSync(join(target, 'package.json'), 'old')
    writeFileSync(join(target, 'keep.txt'), 'keep me')
    const opts = { projectName: 'out', ingeniumVersion: '1.2.3' }
    await expect(scaffold(target, 'minimal', opts)).rejects.toThrow('not empty')
    expect(readFileSync(join(target, 'package.json'), 'utf8')).toBe('old')

    await scaffold(target, 'minimal', { ...opts, force: true })
    expect(readFileSync(join(target, 'package.json'), 'utf8')).toContain('"name": "out"')
    expect(readFileSync(join(target, 'keep.txt'), 'utf8')).toBe('keep me')
  })

  it('reports a file in the way as such', async () => {
    const target = join(dir, 'out')
    writeFileSync(target, 'a file')
    await expect(
      scaffold(target, 'minimal', { projectName: 'out', ingeniumVersion: '1.2.3', force: true }),
    ).rejects.toThrow('not a directory')
  })

  // Creating symlinks needs elevated rights on Windows.
  it.skipIf(process.platform === 'win32')(
    '--force never writes through a symlink out of the project',
    async () => {
      const outside = join(dir, 'outside')
      mkdirSync(outside)
      writeFileSync(join(outside, 'README.md'), 'original')
      const opts = { projectName: 'out', ingeniumVersion: '1.2.3', force: true }

      const viaFile = join(dir, 'via-file')
      mkdirSync(viaFile)
      symlinkSync(join(outside, 'README.md'), join(viaFile, 'README.md'))
      await expect(scaffold(viaFile, 'minimal', opts)).rejects.toThrow('symbolic link')

      const viaDir = join(dir, 'via-dir')
      mkdirSync(viaDir)
      symlinkSync(outside, join(viaDir, 'src'))
      await expect(scaffold(viaDir, 'minimal', opts)).rejects.toThrow('symbolic link')

      expect(readdirSync(outside)).toEqual(['README.md'])
      expect(readFileSync(join(outside, 'README.md'), 'utf8')).toBe('original')
    },
  )
})
