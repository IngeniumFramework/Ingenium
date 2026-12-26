// Text edits and the unified diff shown by a dry run.

/**
 * Characters that a terminal acts on instead of showing: the C0 and C1
 * controls (ESC starts every ANSI sequence), DEL, the Unicode line and
 * paragraph separators, and the bidirectional overrides that reorder what is
 * displayed. Tab is left alone.
 */
const UNPRINTABLE = /[\u0000-\u0008\u000A-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g

/**
 * Makes text from the project safe to print: file names, string literals and
 * source lines can hold escape sequences that erase or rewrite lines of the
 * report, and a file name can hold a newline that starts a forged one.
 * Every such character is shown as `\xNN` or `\uNNNN`, newlines included.
 */
export function printable(text: string): string {
  return text.replace(UNPRINTABLE, (char) => {
    const code = char.charCodeAt(0)
    return code < 0x100
      ? `\\x${code.toString(16).padStart(2, '0')}`
      : `\\u${code.toString(16).padStart(4, '0')}`
  })
}

/** `printable` for one line of a file, which keeps the line ending it has. */
function printableLine(line: string): string {
  const ending = /\r?\n$/.exec(line)?.[0] ?? ''
  return printable(line.slice(0, line.length - ending.length)) + ending
}

export interface Edit {
  /** Offsets into the original text. `start === end` inserts. */
  start: number
  end: number
  text: string
}

/**
 * Applies edits in one forward pass. Insertions at the same offset keep the
 * order they were added in. Overlapping edits mean the planner contradicted
 * itself; that throws, so a file is left alone instead of being half rewritten.
 */
export function applyEdits(text: string, edits: readonly Edit[]): string {
  const ordered = edits.map((edit, index) => ({ edit, index }))
  // At one offset, insertions go first: `)` closing a wrapped expression has to
  // land before a deletion that starts where the expression ends.
  const width = (edit: Edit): number => (edit.end === edit.start ? 0 : 1)
  ordered.sort((a, b) => a.edit.start - b.edit.start || width(a.edit) - width(b.edit) || a.index - b.index)
  let out = ''
  let cursor = 0
  for (const { edit } of ordered) {
    if (edit.start < cursor || edit.end < edit.start) {
      throw new Error(`overlapping edits at offset ${edit.start}`)
    }
    out += text.slice(cursor, edit.start) + edit.text
    cursor = edit.end
  }
  return out + text.slice(cursor)
}

/** Lines with their terminators kept, so that a changed line ending shows up as a change. */
function splitLines(text: string): string[] {
  if (text === '') return []
  const lines = text.split(/(?<=\n)/)
  return lines
}

type Op = { kind: ' ' | '-' | '+'; line: string }

/**
 * Myers' shortest edit script over lines. Source files are small and the two
 * sides are nearly equal, which is the case the algorithm is fast for.
 */
function diffLines(a: readonly string[], b: readonly string[]): Op[] {
  const n = a.length
  const m = b.length
  const max = n + m
  const offset = max
  const trace: Int32Array[] = []
  let v = new Int32Array(2 * max + 2)
  let found = -1
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) x = v[offset + k + 1]!
      else x = v[offset + k - 1]! + 1
      let y = x - k
      while (x < n && y < m && a[x] === b[y]) {
        x++
        y++
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = d
        break
      }
    }
    if (found < 0) v = v.slice()
  }

  const ops: Op[] = []
  let x = n
  let y = m
  for (let d = found; d > 0; d--) {
    const prev = trace[d]!
    const k = x - y
    const prevK = k === -d || (k !== d && prev[offset + k - 1]! < prev[offset + k + 1]!) ? k + 1 : k - 1
    const prevX = prev[offset + prevK]!
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) {
      ops.push({ kind: ' ', line: a[--x]! })
      y--
    }
    if (x === prevX) ops.push({ kind: '+', line: b[--y]! })
    else ops.push({ kind: '-', line: a[--x]! })
  }
  while (x > 0 && y > 0) {
    ops.push({ kind: ' ', line: a[--x]! })
    y--
  }
  return ops.reverse()
}

const CONTEXT = 3

/** A `diff -u` style patch for one file. Empty when nothing changed. */
export function unifiedDiff(path: string, before: string | undefined, after: string): string {
  if (before === after) return ''
  const a = splitLines(before ?? '')
  const b = splitLines(after)
  const ops = diffLines(a, b)

  const shown = printable(path)
  const out: string[] = [before === undefined ? '--- /dev/null\n' : `--- a/${shown}\n`, `+++ b/${shown}\n`]
  let i = 0
  let aLine = 1
  let bLine = 1
  while (i < ops.length) {
    if (ops[i]!.kind === ' ') {
      i++
      aLine++
      bLine++
      continue
    }
    // Start of a hunk: back up over the context, then run until the changes stop.
    const lead = Math.min(CONTEXT, i)
    let start = i - lead
    let end = i
    let quiet = 0
    while (end < ops.length && quiet <= CONTEXT * 2) {
      quiet = ops[end]!.kind === ' ' ? quiet + 1 : 0
      end++
    }
    // Trailing context is capped; the rest belongs to the next hunk or to nothing.
    end -= Math.max(0, quiet - CONTEXT)
    const hunk = ops.slice(start, end)
    const aCount = hunk.filter((op) => op.kind !== '+').length
    const bCount = hunk.filter((op) => op.kind !== '-').length
    const aStart = aLine - lead
    const bStart = bLine - lead
    out.push(
      `@@ -${aCount === 0 ? aStart - 1 : aStart},${aCount} +${bCount === 0 ? bStart - 1 : bStart},${bCount} @@\n`,
    )
    for (const op of hunk) {
      // The diff is for reading. A line with control characters is shown
      // escaped, which a patch tool would not apply; --write is what applies.
      out.push(op.kind + printableLine(op.line))
      if (!op.line.endsWith('\n')) out.push('\n\\ No newline at end of file\n')
    }
    for (let j = i; j < end; j++) {
      if (ops[j]!.kind !== '+') aLine++
      if (ops[j]!.kind !== '-') bLine++
    }
    start = end
    i = end
  }
  return out.join('')
}
