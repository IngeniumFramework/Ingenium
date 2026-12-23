import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseMultipart } from '../src/body/multipart.ts'

afterEach(() => vi.restoreAllMocks())

/**
 * Characters visited by `String.prototype.indexOf` while `run` executes. Counting
 * them shows how the work grows without depending on the speed of the machine.
 */
function charactersScanned(run: () => void): number {
  const original = String.prototype.indexOf
  let scanned = 0
  const spy = vi
    .spyOn(String.prototype, 'indexOf')
    .mockImplementation(function (this: string, needle: string, from = 0) {
      const at = original.call(this, needle, from)
      scanned += (at === -1 ? this.length : at) - from
      return at
    })
  try {
    run()
  } finally {
    spy.mockRestore()
  }
  return scanned
}

function parsePart(disposition: string): void {
  parseMultipart(
    Buffer.from(`--B\r\nContent-Disposition: ${disposition}\r\n\r\nv\r\n--B--\r\n`),
    'multipart/form-data; boundary=B',
  )
}

describe('security: multipart header parsing is linear', () => {
  // A 98 KB body of such parts used to block the event loop for a second.
  it.each<[string, (n: number) => string]>([
    ['semicolons before one "="', (n) => `form-data; name="a"${';'.repeat(n)}x=1`],
    ['semicolons and no "="', (n) => `form-data; name="a"${';'.repeat(n)}`],
    ['names without a value', (n) => `form-data; name="a"${';y'.repeat(n / 2)};x=1`],
    ['semicolons in a quoted value', (n) => `form-data; name="${';'.repeat(n)}"`],
    ['equals signs in a value', (n) => `form-data; name="a"; x=${'='.repeat(n)}`],
    ['many parameters', (n) => `form-data; name="a"${Array.from({ length: n / 8 }, (_, i) => `;p${i}=1`).join('')}`],
  ])('%s', (_name, header) => {
    const small = charactersScanned(() => parsePart(header(1_000)))
    const large = charactersScanned(() => parsePart(header(8_000)))
    // 8 times the input: 8 times the work when linear, 64 times when quadratic.
    expect(large / small).toBeLessThan(12)
    expect(large).toBeLessThan(8_000 * 6)
  })
})
