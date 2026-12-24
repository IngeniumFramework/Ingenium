import { Buffer } from 'node:buffer'
import { IngeniumBadRequestError, IngeniumPayloadTooLargeError } from '../errors.ts'
import { assertByteLimit } from './limit.ts'
import type { MultipartFile, MultipartOptions, MultipartResult } from './multipart-types.ts'

/** Default per-file cap: 10 MiB. */
const DEFAULT_MAX_FILE_SIZE = 10 * 1024 * 1024
/** Default per-field (non-file) cap: 1 MiB. */
const DEFAULT_MAX_FIELD_SIZE = 1 * 1024 * 1024
/** Default file-count cap. */
const DEFAULT_MAX_FILES = 20
/** Default field-count cap. */
const DEFAULT_MAX_FIELDS = 100

/** RFC 2046 section 5.1.1: a boundary is 1 to 70 characters. */
const MAX_BOUNDARY_LENGTH = 70
/** Header block cap per part. Real parts carry two or three short headers. */
const MAX_PART_HEADER_BYTES = 16 * 1024

const CRLF = Buffer.from('\r\n')
const DOUBLE_CRLF = Buffer.from('\r\n\r\n')
const DASH_DASH = Buffer.from('--')

/**
 * Parse the `; name=value; name="quoted; value"` tail of a header.
 *
 * Splitting on `;` is not enough: a quoted string may contain one, so a file
 * called `a;b.txt` came out as `"a`, and text inside a quoted filename could be
 * read as another parameter. Duplicate parameters are rejected instead of
 * picking one, because a proxy in front of the app may pick the other.
 *
 * Only `\"` and `\\` are treated as escapes. Browsers do not escape backslashes,
 * so unescaping every `\x` would mangle a name such as `C:\temp\x.txt`.
 *
 * After a closing quote only whitespace may precede the next `;`. Skipping
 * ahead to that `;` accepted `name="role"junk`, which another parser reads as a
 * different name or as no parameter at all, so the two disagree about the part.
 *
 * The header comes from the client, so every search has to resume where the last
 * one stopped. Looking for `=` again after each `;` made thousands of `;` in one
 * header take quadratic time, and a 100 KB body blocked the process for a second.
 */
function parseHeaderParams(value: string): Map<string, string> {
  const params = new Map<string, string>()
  let i = value.indexOf(';')
  let eq = -1
  while (i !== -1 && i < value.length) {
    i++ // skip ';'
    if (eq < i) eq = value.indexOf('=', i)
    if (eq === -1) break
    const semi = value.indexOf(';', i)
    if (semi !== -1 && semi < eq) {
      // A parameter without a value (`; foo;`): ignore it.
      i = semi
      continue
    }
    const name = value.slice(i, eq).trim().toLowerCase()
    i = eq + 1
    while (value[i] === ' ' || value[i] === '\t') i++
    let out: string
    if (value[i] === '"') {
      let end = i + 1
      while (end < value.length && value[end] !== '"') {
        end += value[end] === '\\' && (value[end + 1] === '"' || value[end + 1] === '\\') ? 2 : 1
      }
      if (end >= value.length) {
        throw new IngeniumBadRequestError('Malformed multipart header: unterminated quoted string')
      }
      out = value.slice(i + 1, end).replace(/\\(["\\])/g, '$1')
      // Walks forward from the quote, so the scan stays linear.
      i = end + 1
      while (value[i] === ' ' || value[i] === '\t') i++
      if (i < value.length && value[i] !== ';') {
        throw new IngeniumBadRequestError(
          'Malformed multipart header: unexpected characters after quoted string',
        )
      }
    } else {
      const next = value.indexOf(';', i)
      out = value.slice(i, next === -1 ? undefined : next).trim()
      i = next
    }
    if (params.has(name)) {
      throw new IngeniumBadRequestError(`Malformed multipart header: duplicate parameter "${name}"`)
    }
    params.set(name, out)
  }
  return params
}

/**
 * Extract the `boundary` parameter from a `Content-Type` header.
 * Per RFC 7578 / RFC 2046 the boundary is required and case-insensitive
 * parameter name; the value may be quoted.
 */
function extractBoundary(contentType: string | undefined): string {
  if (!contentType) {
    throw new IngeniumBadRequestError('Content-Type header missing')
  }
  // The mime type itself is case-insensitive.
  const semi = contentType.indexOf(';')
  const mime = (semi === -1 ? contentType : contentType.slice(0, semi)).trim().toLowerCase()
  if (mime !== 'multipart/form-data') {
    throw new IngeniumBadRequestError('Content-Type is not multipart/form-data')
  }
  const boundary = parseHeaderParams(contentType).get('boundary')
  if (boundary === undefined) throw new IngeniumBadRequestError('multipart boundary missing')
  if (boundary.length === 0) throw new IngeniumBadRequestError('multipart boundary is empty')
  if (boundary.length > MAX_BOUNDARY_LENGTH) {
    throw new IngeniumBadRequestError(
      `multipart boundary is longer than ${MAX_BOUNDARY_LENGTH} characters`,
    )
  }
  return boundary
}

interface PartHeaders {
  /** form-data field name (`Content-Disposition: ...; name="..."`). */
  name: string
  /** filename, if present. Presence marks the part as a file. */
  filename: string | undefined
  /** Content-Type header, if present. */
  contentType: string | undefined
}

/**
 * Parse the headers of a single part from a header-block string (already
 * split off at the `\r\n\r\n` boundary). Header names are case-insensitive.
 *
 * `Content-Disposition` and `Content-Type` may each appear once. With two of
 * them the last used to win, while busboy and most filters in front of an app
 * take the first: the same part was a text field to the filter and a file (or a
 * file of another type) to the app. Rejecting is the only reading both share.
 * Other headers are not interpreted, so repeating them changes nothing.
 */
function parsePartHeaders(block: string): PartHeaders {
  const lines = block.split('\r\n')
  let name: string | undefined
  let filename: string | undefined
  let contentType: string | undefined
  // Flags rather than `!== undefined`: a disposition without a `name` and an
  // empty `Content-Type:` are occurrences too.
  let sawDisposition = false
  let sawContentType = false

  for (const line of lines) {
    if (line.length === 0) continue
    const colon = line.indexOf(':')
    if (colon === -1) {
      throw new IngeniumBadRequestError('Malformed multipart body: invalid header line')
    }
    const headerName = line.slice(0, colon).trim().toLowerCase()
    const headerValue = line.slice(colon + 1).trim()

    if (headerName === 'content-disposition') {
      if (sawDisposition) {
        throw new IngeniumBadRequestError('Malformed multipart body: repeated Content-Disposition header')
      }
      sawDisposition = true
      // form-data; name="x"; filename="y"
      const semi = headerValue.indexOf(';')
      const disposition = (semi === -1 ? headerValue : headerValue.slice(0, semi)).trim().toLowerCase()
      if (disposition !== 'form-data') {
        throw new IngeniumBadRequestError('Malformed multipart body: unsupported Content-Disposition')
      }
      const params = parseHeaderParams(headerValue)
      name = params.get('name')
      filename = params.get('filename')
    } else if (headerName === 'content-type') {
      if (sawContentType) {
        throw new IngeniumBadRequestError('Malformed multipart body: repeated Content-Type header')
      }
      sawContentType = true
      contentType = headerValue
    }
    // Other headers (Content-Transfer-Encoding etc.) are ignored.
  }

  if (name === undefined) {
    throw new IngeniumBadRequestError('Malformed multipart body: missing form-data name')
  }
  return { name, filename, contentType }
}

/**
 * Stash a parsed field into `fields` / `files`, collapsing repeated names
 * into arrays in arrival order. Mixing field+file under one name follows
 * arrival order too (rare; not specifically supported).
 */
function appendField(
  result: MultipartResult,
  headers: PartHeaders,
  body: Buffer,
): void {
  if (headers.filename !== undefined) {
    const file: MultipartFile = {
      filename: headers.filename,
      mimeType: headers.contentType ?? 'application/octet-stream',
      size: body.length,
      data: body,
    }
    const existing = result.files[headers.name]
    if (existing === undefined) {
      result.files[headers.name] = file
    } else if (Array.isArray(existing)) {
      existing.push(file)
    } else {
      result.files[headers.name] = [existing, file]
    }
  } else {
    const value = body.toString('utf8')
    const existing = result.fields[headers.name]
    if (existing === undefined) {
      result.fields[headers.name] = value
    } else if (Array.isArray(existing)) {
      existing.push(value)
    } else {
      result.fields[headers.name] = [existing, value]
    }
  }
}

/**
 * Parse a `multipart/form-data` request body. Operates on raw bytes — boundary
 * sequences can legally appear inside binary file payloads, so we never
 * convert the payload to a string before splitting.
 *
 * @param buffer Full body bytes (already buffered & length-checked by caller).
 * @param contentType Raw `Content-Type` header — boundary is extracted from it.
 * @param opts Limits and filters.
 */
export function parseMultipart(
  buffer: Buffer,
  contentType: string | undefined,
  opts: MultipartOptions = {},
): MultipartResult {
  const maxFileSize = opts.maxFileSize ?? DEFAULT_MAX_FILE_SIZE
  const maxFieldSize = opts.maxFieldSize ?? DEFAULT_MAX_FIELD_SIZE
  const maxFiles = opts.maxFiles ?? DEFAULT_MAX_FILES
  const maxFields = opts.maxFields ?? DEFAULT_MAX_FIELDS
  const allowed = opts.allowedMimePrefixes
  assertByteLimit('maxFileSize', maxFileSize)
  assertByteLimit('maxFieldSize', maxFieldSize)
  assertByteLimit('maxFiles', maxFiles)
  assertByteLimit('maxFields', maxFields)

  const boundary = extractBoundary(contentType)
  // Use null-prototype maps so an attacker-chosen part name (`__proto__`,
  // `constructor`, `prototype`) is stored as plain own-data instead of tripping
  // the `__proto__` setter — which would otherwise reparent the maps' prototype
  // and corrupt the membership/lookup logic in `appendField`. Mirrors the query
  // parser's `toShallowArrayObject` in context.ts.
  const result: MultipartResult = {
    fields: Object.create(null),
    files: Object.create(null),
  }

  // Empty body → empty result. (No boundary delimiter at all.)
  if (buffer.length === 0) return result

  // RFC 7578: each part is preceded by `--<boundary>`. The first occurrence
  // may not be at byte 0 (a "preamble" is permitted but must be ignored).
  const dashBoundary = Buffer.concat([DASH_DASH, Buffer.from(boundary)])

  // A delimiter only counts at the start of a line, so the same characters in
  // the middle of preamble text do not open a part.
  const delimiter = Buffer.concat([CRLF, dashBoundary])

  let cursor: number
  if (buffer.subarray(0, dashBoundary.length).equals(dashBoundary)) {
    cursor = 0
  } else {
    const afterPreamble = buffer.indexOf(delimiter)
    cursor = afterPreamble === -1 ? -1 : afterPreamble + CRLF.length
  }
  if (cursor === -1) {
    throw new IngeniumBadRequestError('Malformed multipart body: opening boundary not found')
  }
  cursor += dashBoundary.length

  let fileCount = 0
  let fieldCount = 0

  // Loop over parts. After each `--<boundary>` we expect either:
  //   `--`     → final close delimiter (end of stream)
  //   `\r\n`   → start of a part (headers follow)
  // anything else is malformed.
  for (;;) {
    if (cursor + 2 > buffer.length) {
      throw new IngeniumBadRequestError('Malformed multipart body: truncated after boundary')
    }
    // Final delimiter: `--<boundary>--`
    if (buffer[cursor] === 0x2d && buffer[cursor + 1] === 0x2d) {
      // Close delimiter — done. We deliberately accept any trailing epilogue.
      return result
    }
    // Otherwise expect CRLF before headers.
    if (buffer[cursor] !== 0x0d || buffer[cursor + 1] !== 0x0a) {
      throw new IngeniumBadRequestError('Malformed multipart body: expected CRLF after boundary')
    }
    cursor += 2

    // Header block ends at the first `\r\n\r\n`.
    const headerEnd = buffer.indexOf(DOUBLE_CRLF, cursor)
    if (headerEnd === -1) {
      throw new IngeniumBadRequestError('Malformed multipart body: missing header terminator')
    }
    if (headerEnd - cursor > MAX_PART_HEADER_BYTES) {
      throw new IngeniumBadRequestError('Malformed multipart body: part headers too large')
    }
    const headerBlock = buffer.subarray(cursor, headerEnd).toString('utf8')
    const headers = parsePartHeaders(headerBlock)
    cursor = headerEnd + DOUBLE_CRLF.length

    // Body bytes run until the next `\r\n--<boundary>`. Boundaries may appear
    // inside binary payloads so we MUST scan bytes, not strings.
    const partEnd = buffer.indexOf(delimiter, cursor)
    if (partEnd === -1) {
      throw new IngeniumBadRequestError('Malformed multipart body: missing closing boundary')
    }

    const partBody = buffer.subarray(cursor, partEnd)

    if (headers.filename !== undefined) {
      // File part — apply size + count + mime checks.
      if (partBody.length > maxFileSize) {
        throw new IngeniumPayloadTooLargeError(
          `File "${headers.filename}" exceeded ${maxFileSize} bytes`,
        )
      }
      if (allowed && allowed.length > 0) {
        const mime = (headers.contentType ?? 'application/octet-stream').toLowerCase()
        const ok = allowed.some((prefix) => mime.startsWith(prefix.toLowerCase()))
        if (!ok) {
          throw new IngeniumBadRequestError('Disallowed mime type')
        }
      }
      fileCount++
      if (fileCount > maxFiles) {
        throw new IngeniumBadRequestError('Too many files')
      }
    } else {
      // Plain field — cap its size independently of the file/body limits so a
      // raised `maxBytes` doesn't turn a single text field into an unbounded
      // memory sink (the value is materialized as a UTF-8 string).
      if (partBody.length > maxFieldSize) {
        throw new IngeniumPayloadTooLargeError(
          `Field "${headers.name}" exceeded ${maxFieldSize} bytes`,
        )
      }
      fieldCount++
      if (fieldCount > maxFields) {
        throw new IngeniumBadRequestError('Too many fields')
      }
    }

    appendField(result, headers, partBody)

    cursor = partEnd + delimiter.length
    // Next iteration will check for `--` (close) or `\r\n` (next part).
  }
}
