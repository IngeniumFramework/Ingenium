# `IngeniumBody` — `ctx.body`

The lazy body accessor. One instance per `IngeniumContext` (pool-bound), so the per-request cost is just a `_reset()`. The adapter attaches the request stream, content-type, and content-length on every request; nothing is read until you call a parser.

```ts
class IngeniumBody {
  json<T>(schema?, maxBytes?): Promise<T>
  text(maxBytes?): Promise<string>
  urlencoded(maxBytes?, maxFields?): Promise<Record<string, string>>
  buffer(maxBytes?): Promise<Buffer>
  stream(): Readable
  multipart(opts?: MultipartOptions): Promise<MultipartResult>
}
```

The default size limit for `json`, `text`, `urlencoded`, `buffer`, and `multipart.maxBytes` is **100,000 bytes**, close to Express's `body-parser` default of `'100kb'`. Override per call. A limit of `NaN` or below zero throws a `RangeError`.

The app-wide [`maxRequestBytes`](./app.md#ingeniumappoptions) (2 MiB) also applies, to every way of reading the body, and a larger per-call limit does not lift it.

A body that breaks off early, or whose length differs from its `Content-Length`, rejects with `IngeniumBadRequestError`. You never get half a body.

### Buffer-level parse cache

`json`, `text`, `urlencoded`, and `buffer` share a single cached `Buffer` of the raw request bytes. The first consumer reads the wire and caches; subsequent calls re-decode from the cache. This means an audit / logging middleware can peek at the body and the handler can still parse it:

```ts
app.use(async (ctx, next) => {
  if (ctx.headers['content-type']?.startsWith('application/json')) {
    const body = await ctx.body.json()      // first read — caches the buffer
    logger.info({ path: ctx.path, body })
  }
  await next()
})

app.post('/users', async (ctx) => {
  const user = await ctx.body.json(zodSchema)  // re-decodes from cache, validates fresh
  return user
})
```

The cache stores **raw bytes**, not parsed objects — different schemas on different reads all validate against fresh `JSON.parse` output. `stream()` and `multipart()` are **terminal**: they consume the source and disable subsequent reads.

`maxBytes` is enforced against the cached length on every subsequent call — a second consumer passing a tighter cap than the original still gets a 413.

## `json(schema?, maxBytes?)`

```ts
json<T = unknown>(
  schema?: StandardSchemaV1<unknown, T> | SafeParseSchema<T> | ParseSchema<T>,
  maxBytes?: number,
): Promise<T>
```

Reads the body, decodes UTF-8, then `JSON.parse` (an empty body parses as `null`). If a schema is supplied, the parsed value is validated. Without one the result is `unknown`.

Schema detection order:

1. **Standard Schema v1** — anything where `isStandardSchema(x)` returns `true` (`x['~standard'].version === 1` and `validate` is a function). Validate may be sync or async.
2. **Zod-like `safeParse(input)`** — anything with a `safeParse` method that returns `{ success, data }` or `{ success: false, error: { issues } }`.
3. **Plain `parse(input): T`** — anything with a `parse` method that returns the value or throws.

```ts
import { type } from 'arktype'
import { z } from 'zod'

// Standard Schema (any vendor)
const A = type({ name: 'string' })
const a = await ctx.body.json(A)

// Zod
const B = z.object({ name: z.string(), email: z.string().email() })
const b = await ctx.body.json(B)

// Plain parser
const C = { parse(x: unknown) { /* ... */ return x as { name: string } } }
const c = await ctx.body.json(C)
```

Validation failures throw `IngeniumValidationError` with a `fields: Record<string, string>` map. Standard Schema and Zod paths are dot-joined (`['user','email']` → `'user.email'`); the empty path becomes `'_'`.

Throws:
- `IngeniumBadRequestError` — invalid JSON.
- `IngeniumValidationError` — schema rejected the parsed value.
- `IngeniumPayloadTooLargeError` — body exceeded `maxBytes`.

## `text(maxBytes?)`

```ts
text(maxBytes?: number): Promise<string>
```

Buffer the body and decode as UTF-8. Default `maxBytes`: 100,000.

## `urlencoded(maxBytes?, maxFields?)`

```ts
urlencoded(maxBytes?: number, maxFields?: number): Promise<Record<string, string>>
```

Parse the body as `application/x-www-form-urlencoded` via `URLSearchParams`. Repeated keys collapse to the last value (use `ctx.body.text()` and parse manually if you need arrays). Default `maxBytes`: 100,000. More than `maxFields` fields (default 1000) throw a 400. The result has no prototype, so use `'name' in form` rather than `form.hasOwnProperty('name')`.

## `buffer(maxBytes?)`

```ts
buffer(maxBytes?: number): Promise<Buffer>
```

Buffer the entire body into a single `Buffer`. Default `maxBytes`: 100,000.

The implementation short-circuits when `Content-Length` already exceeds `maxBytes` — in that case `IngeniumPayloadTooLargeError` is thrown without buffering anything. Otherwise the bytes are counted as they arrive, and reading stops at the cap. The default 413 response closes the connection.

If the request had no body, returns `Buffer.alloc(0)`.

## `stream()`

```ts
stream(): Readable
```

Hand back the body as a `node:stream` `Readable`. It fails with a 413 error once more than `maxRequestBytes` arrive, and with a 400 error if the client disconnects. Throws `IngeniumBadRequestError` if the body has already been consumed by another parser, or if the request has no body. After calling `stream()`, you own the bytes — no other parser will read them.

Use `pipeline()` to write the body somewhere. It rejects when the upload fails, while a handler that uses `.pipe(dest)` and waits for `'finish'` waits forever. A failed upload also destroys the destination of `.pipe(dest)`, unless you pass `{ end: false }`.

```ts
import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'

app.post('/upload', async (ctx) => {
  const stream = ctx.body.stream()
  await pipeline(stream, fs.createWriteStream('/tmp/upload'))
  return { ok: true }
})
```

## `multipart(opts?)`

```ts
multipart(opts?: MultipartOptions): Promise<MultipartResult>
```

Parse the body as `multipart/form-data` (RFC 7578). Returns an object of plain-text `fields` plus fully buffered `files`. For very large uploads, prefer `stream()` and parse manually — `multipart()` holds every file in memory.

### `MultipartOptions`

```ts
interface MultipartOptions {
  maxBytes?: number              // total body cap.   default 100_000, see below
  maxFileSize?: number           // per-file cap.     default 10 * 1024 * 1024 (10 MiB)
  maxFiles?: number              // file part count.  default 20
  maxFields?: number             // text field count. default 100
  maxFieldSize?: number          // per-field cap.    default 1_048_576 (1 MiB)
  allowedMimePrefixes?: string[] // e.g. ['image/']. default: any
}
```

If you set `maxFileSize` but not `maxBytes`, `maxBytes` becomes `maxFileSize` + 100,000. `maxRequestBytes` still applies, so raise it in `ingenium()` for uploads above 2 MiB.

All limits are validated mid-parse — exceeding any throws before the full body is decoded so memory stays bounded.

### `MultipartFile`

```ts
interface MultipartFile {
  filename: string  // as supplied by client
  mimeType: string  // from part Content-Type, default 'application/octet-stream'
  size: number      // byte length of `data`
  data: Buffer      // raw bytes (fully buffered)
}
```

### `MultipartResult`

```ts
interface MultipartResult {
  fields: Record<string, string | string[]>           // repeats collapse to array
  files:  Record<string, MultipartFile | MultipartFile[]>
}
```

### Failure modes

| Throw | Cause |
|---|---|
| `IngeniumPayloadTooLargeError` | Body exceeds `maxBytes`, a file exceeds `maxFileSize`, OR a text field exceeds `maxFieldSize`. |
| `IngeniumBadRequestError` | Too many files / fields, disallowed MIME prefix, missing/wrong `Content-Type`, missing boundary, malformed body. Malformed includes a part with a repeated `Content-Disposition` or `Content-Type` header, and text after a quoted parameter value. |

## Schema types

```ts
interface ParseSchema<T> {
  parse(input: unknown): T
}

interface SafeParseSchema<T> {
  safeParse(input: unknown): { success: true; data: T }
                           | { success: false; error: { issues: { path: ReadonlyArray<string|number>; message: string }[] } }
}
```

Both are exported as `ParseSchema` and `SafeParseSchema` from `'ingenium'`. See [schema.md](./schema.md) for the Standard Schema v1 surface (`StandardSchemaV1`, `isStandardSchema`, etc.).
