/**
 * Parse JSON that came out of Redis, dropping every `__proto__` key.
 *
 * `JSON.parse` turns `{"__proto__": ...}` into an own property. That is inert
 * until some code copies the object key by key or with `Object.assign`, which
 * then swaps the copy's prototype for attacker-chosen data. Session values and
 * job payloads often originate in a request body, so strip it at the door.
 *
 * Throws on malformed input, like `JSON.parse`.
 */
export function parseUntrusted(raw: string): unknown {
  // A reviver is slow, so only pay for it when the key could be present. The
  // escape check covers a key spelled with a unicode escape for `_`.
  if (!/__proto__|\\u005f/i.test(raw)) return JSON.parse(raw)
  return JSON.parse(raw, function (this: unknown, key: string, value: unknown) {
    return key === '__proto__' ? undefined : value
  })
}
