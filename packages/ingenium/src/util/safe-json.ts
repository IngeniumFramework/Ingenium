/**
 * `safeJsonStringify(value, opts?)` — a lenient `JSON.stringify` that never
 * throws on circular references or `BigInt` values.
 *
 * Behavior:
 * - Circular references → replaced with the string `'[Circular]'`. Only true
 *   cycles: the same object appearing twice side by side is written twice.
 * - `BigInt` values     → serialized as a JSON string (e.g. `1n` → `"1"`).
 *   This preserves precision and is reversible by the caller; if you need a
 *   different convention, pass your own `replacer`.
 * - Symbol values       → omitted (matches `JSON.stringify` default).
 * - Functions           → omitted (matches `JSON.stringify` default).
 *
 * Intended for opt-in use by callers who want lenient behavior — the
 * default `ctx.json()` path remains strict and surfaces a
 * `IngeniumUnserializableError` so the bug is visible.
 *
 * @example
 *   import { safeJsonStringify } from 'ingenium'
 *   ctx.send(safeJsonStringify(value), 200)
 *   ctx.set('content-type', 'application/json; charset=utf-8')
 */

/** Options for `safeJsonStringify`. */
export interface SafeJsonStringifyOptions {
  /**
   * Pass-through to `JSON.stringify`'s third argument — number of spaces or
   * indent string for pretty-printing. Defaults to no indentation.
   */
  space?: string | number
  /**
   * Optional user replacer applied AFTER the cycle/BigInt sanitization. If
   * provided, behaves like `JSON.stringify`'s second argument.
   */
  replacer?: (key: string, value: unknown) => unknown
}

/**
 * Stringify `value` without throwing on circular structures or `BigInt`s.
 * See module doc for the exact substitution rules.
 */
export function safeJsonStringify(
  value: unknown,
  opts: SafeJsonStringifyOptions = {},
): string {
  // The chain of objects currently being serialized, outermost first. A cycle is
  // a value that contains itself, so only ancestors matter; remembering every
  // object ever seen would also flag harmless repeats and drop their data.
  const ancestors: unknown[] = []
  const userReplacer = opts.replacer

  // `function` because JSON.stringify passes the object holding `key` as `this`.
  const replacer = function (this: unknown, key: string, val: unknown): unknown {
    // Back out of the branches that finished since the last call.
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop()

    let v: unknown = val
    if (typeof v === 'bigint') {
      // Preserve precision by emitting as a JSON string.
      v = v.toString()
    } else if (typeof v === 'object' && v !== null && ancestors.includes(v)) {
      return '[Circular]'
    }
    if (userReplacer) v = userReplacer(key, v)
    if (typeof v === 'object' && v !== null) ancestors.push(v)
    return v
  }

  // `JSON.stringify` returns `undefined` for top-level `undefined`,
  // functions, and symbols — normalize to the literal string 'undefined'
  // so the return type contract (`string`) holds.
  const out = JSON.stringify(value, replacer, opts.space)
  return out === undefined ? 'undefined' : out
}
