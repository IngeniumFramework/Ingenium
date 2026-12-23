import { Buffer } from 'node:buffer'
import { timingSafeEqual } from 'node:crypto'

/**
 * Constant-time string comparison that never throws.
 *
 * `timingSafeEqual` throws a RangeError on unequal BYTE lengths, so guarding it
 * with a `string.length` check is not enough: a multibyte character makes two
 * strings of equal length differ in bytes, and attacker input becomes a 500.
 *
 * Signatures are compared in their encoded form on purpose. Decoding base64url
 * first silently drops invalid characters and trailing bits, so many different
 * strings would verify as the same signature.
 */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}
