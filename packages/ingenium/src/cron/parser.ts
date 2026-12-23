/**
 * 5-field crontab parser + "next fire time" calculator.
 *
 * Grammar (per field):
 *   - `*`              every value
 *   - `N`              literal
 *   - `N-M`            inclusive range
 *   - `* / S` or `N-M / S`  step
 *   - `A,B,C`          list (each entry can be any of the above)
 *
 * Supported field ranges:
 *   minute  0-59
 *   hour    0-23
 *   dom     1-31
 *   month   1-12, or 3-letter names jan|feb|...|dec
 *   dow     0-6  (sunday=0), or 3-letter names sun|mon|...|sat
 *
 * Explicitly NOT supported (would need a different parser):
 *   - 6-field syntax with seconds
 *   - L (last day-of-month), W (weekday), # (nth-of-month)
 *   - Predefined macros (@hourly, @daily, ...)
 *
 * Day-of-month vs day-of-week conflict resolution, as in Vixie cron: when
 * BOTH `dom` and `dow` are restricted, the cron fires when EITHER matches.
 * A field that starts with `*` (so `*` but also a step such as `*` + `/2`) is
 * not "restricted"; if either field is like that, BOTH must match. Hence
 * `0 0 1 * 1` is "the 1st, and every Monday", while a dom of `*` + `/2` with a
 * dow of `1` is "Mondays that fall on an odd day".
 */

// Maps, not object literals: a lookup on an object also finds `constructor`
// and the rest of Object.prototype.
const MONTH_NAMES: ReadonlyMap<string, number> = new Map([
  ['jan', 1], ['feb', 2], ['mar', 3], ['apr', 4], ['may', 5], ['jun', 6],
  ['jul', 7], ['aug', 8], ['sep', 9], ['oct', 10], ['nov', 11], ['dec', 12],
])

const DOW_NAMES: ReadonlyMap<string, number> = new Map([
  ['sun', 0], ['mon', 1], ['tue', 2], ['wed', 3], ['thu', 4], ['fri', 5], ['sat', 6],
])

interface FieldSpec {
  min: number
  max: number
  /** Optional name → number map (months, weekdays). */
  names?: ReadonlyMap<string, number>
}

const FIELDS: { minute: FieldSpec; hour: FieldSpec; dom: FieldSpec; month: FieldSpec; dow: FieldSpec } = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dom: { min: 1, max: 31 },
  month: { min: 1, max: 12, names: MONTH_NAMES },
  dow: { min: 0, max: 6, names: DOW_NAMES },
}

/** Parsed match-set. `Set<number>` of all valid integers per field. */
export interface CronMatch {
  minute: Set<number>
  hour: Set<number>
  dom: Set<number>
  month: Set<number>
  dow: Set<number>
  /** Did the original `dom` field start with `*`? Used for dom/dow conflict resolution. */
  domIsWild: boolean
  /** Did the original `dow` field start with `*`? */
  dowIsWild: boolean
  /**
   * Did the `minute` or `hour` field start with `*`? Such a spec describes an
   * interval ("every 15 minutes"); anything else names fixed times of day. The
   * two behave differently across a DST change, see {@link nextFireFrom}.
   * Optional so hand-built matches keep compiling; absent means fixed times.
   */
  isInterval?: boolean
}

/**
 * Parse a 5-field crontab spec into a {@link CronMatch}. Throws on any
 * malformed input — out-of-range, wrong field count, garbage characters.
 */
export function parseCronSpec(spec: string): CronMatch {
  if (typeof spec !== 'string') {
    throw new Error(`ingenium: cron spec must be a string (got ${typeof spec})`)
  }
  const trimmed = spec.trim()
  if (trimmed === '') throw new Error('ingenium: cron spec is empty')

  const fields = trimmed.split(/\s+/)
  if (fields.length !== 5) {
    throw new Error(
      `ingenium: cron spec must have exactly 5 fields (got ${fields.length}: "${spec}"). ` +
      `Six-field specs with seconds are not supported in v0.0.1.`,
    )
  }

  const [minuteF, hourF, domF, monthF, dowF] = fields as [string, string, string, string, string]
  return {
    minute: parseField(minuteF, FIELDS.minute, 'minute'),
    hour: parseField(hourF, FIELDS.hour, 'hour'),
    dom: parseField(domF, FIELDS.dom, 'day-of-month'),
    month: parseField(monthF, FIELDS.month, 'month'),
    dow: parseField(dowF, FIELDS.dow, 'day-of-week'),
    domIsWild: domF[0] === '*',
    dowIsWild: dowF[0] === '*',
    isInterval: minuteF[0] === '*' || hourF[0] === '*',
  }
}

function parseField(field: string, spec: FieldSpec, label: string): Set<number> {
  const out = new Set<number>()
  for (const part of field.split(',')) {
    expandPart(part, spec, label, out)
  }
  if (out.size === 0) {
    throw new Error(`ingenium: cron field "${label}" produced no matches ("${field}")`)
  }
  return out
}

function expandPart(part: string, spec: FieldSpec, label: string, out: Set<number>): void {
  if (part === '') throw new Error(`ingenium: empty cron sub-expression in "${label}"`)

  // Step: optional. Either `*/N`, `A-B/N`, or `A/N` (treated as `A-max/N`).
  let step = 1
  let body = part
  const slashIdx = part.indexOf('/')
  if (slashIdx >= 0) {
    body = part.slice(0, slashIdx)
    const stepStr = part.slice(slashIdx + 1)
    if (!/^\d+$/.test(stepStr)) {
      throw new Error(`ingenium: cron step in "${label}" must be a positive integer ("${part}")`)
    }
    step = parseInt(stepStr, 10)
    if (step <= 0) {
      throw new Error(`ingenium: cron step in "${label}" must be > 0 ("${part}")`)
    }
  }

  let lo: number
  let hi: number
  if (body === '*') {
    lo = spec.min
    hi = spec.max
  } else if (body.includes('-')) {
    const ends = body.split('-')
    if (ends.length !== 2) {
      throw new Error(`ingenium: cron range "${body}" in "${label}" must have the form A-B`)
    }
    const a = parseAtom(ends[0]!, spec, label)
    const b = parseAtom(ends[1]!, spec, label)
    if (a > b) {
      throw new Error(`ingenium: cron range "${body}" in "${label}" is reversed (${a} > ${b})`)
    }
    lo = a
    hi = b
  } else {
    const v = parseAtom(body, spec, label)
    if (slashIdx >= 0) {
      // `N/S` form → `N-max/S`
      lo = v
      hi = spec.max
    } else {
      lo = hi = v
    }
  }

  if (lo < spec.min || hi > spec.max) {
    throw new Error(
      `ingenium: cron value out of range in "${label}" — got ${lo}..${hi}, allowed ${spec.min}..${spec.max}`,
    )
  }

  for (let i = lo; i <= hi; i += step) out.add(i)
}

function parseAtom(atom: string, spec: FieldSpec, label: string): number {
  if (atom === '') throw new Error(`ingenium: empty cron atom in "${label}"`)
  if (/^-?\d+$/.test(atom)) {
    const n = parseInt(atom, 10)
    if (n < 0) {
      throw new Error(`ingenium: cron value in "${label}" must be non-negative ("${atom}")`)
    }
    return n
  }
  const named = spec.names?.get(atom.toLowerCase())
  if (named !== undefined) return named
  throw new Error(`ingenium: cron atom "${atom}" in "${label}" is not a number or known name`)
}

// ─── Next-fire calculation ──────────────────────────────────────────────────

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/**
 * How many calendar days to search. The Gregorian calendar repeats every 400
 * years, but the longest wait for any day/month/weekday combination is 40
 * (Feb 29 on a given weekday, across a skipped leap year such as 2100).
 */
const MAX_SEARCH_DAYS = 41 * 366

/**
 * Given a parsed {@link CronMatch}, find the next moment strictly after `from`
 * that matches the spec, in the given IANA timezone. Returns `null` if the spec
 * matches no date at all (e.g. February 30th).
 *
 * Works on calendar days: a day that can't match is rejected with integer
 * arithmetic, and only a matching day needs its UTC offset looked up. Stepping
 * minute by minute instead would block the event loop for seconds on a yearly
 * spec in a non-UTC zone, where every step costs an `Intl` call.
 *
 * Clock changes follow Vixie cron, which distinguishes two kinds of spec:
 *   - Fixed times (`30 2 * * *`) run exactly once per matching day. A time the
 *     clocks skip runs that much later on the clock (02:30 becomes 03:30); a
 *     time that occurs twice runs at the first occurrence only. A nightly
 *     invoice job must neither be missed nor run twice.
 *   - Intervals (`*` in the minute or hour field) follow elapsed time: skipped
 *     minutes don't exist, repeated ones run again.
 */
export function nextFireFrom(match: CronMatch, from: Date, timezone = 'UTC'): Date | null {
  const fromMs = from.getTime()
  if (Number.isNaN(fromMs)) return null

  const offsetAt = timezone === 'UTC' ? utcOffset : zoneOffsetReader(timezone)
  const minutes = [...match.minute].sort((a, b) => a - b)
  const hours = [...match.hour].sort((a, b) => a - b)

  // "Local" timestamps below are wall-clock fields packed as if they were UTC.
  // Start a day early: a time shifted out of a DST gap can land on the next
  // calendar day in zones that change at midnight or skip a whole day.
  const localNow = fromMs + offsetAt(fromMs)
  const firstDay = Math.floor(localNow / DAY_MS) * DAY_MS - DAY_MS

  for (let i = 0; i < MAX_SEARCH_DAYS; i++) {
    const day = firstDay + i * DAY_MS
    if (!matchesDay(match, new Date(day))) continue
    const hit = firstFireOnDay(day, hours, minutes, match.isInterval === true, fromMs, offsetAt)
    if (hit !== null) return new Date(hit)
  }
  return null
}

/**
 * Throw if `timezone` is not a zone this runtime knows. Lets callers reject a
 * bad zone at registration instead of at the first schedule computation.
 */
export function assertTimezone(timezone: string): void {
  if (timezone !== 'UTC') zoneOffsetReader(timezone)
}

function matchesDay(m: CronMatch, day: Date): boolean {
  if (!m.month.has(day.getUTCMonth() + 1)) return false
  const domOk = m.dom.has(day.getUTCDate())
  const dowOk = m.dow.has(day.getUTCDay())
  // See the dom/dow note at the top of this file.
  return m.domIsWild || m.dowIsWild ? domOk && dowOk : domOk || dowOk
}

/** Earliest matching instant after `fromMs` on the local calendar day `day`, or `null`. */
function firstFireOnDay(
  day: number,
  hours: readonly number[],
  minutes: readonly number[],
  isInterval: boolean,
  fromMs: number,
  offsetAt: (utcMs: number) => number,
): number | null {
  // Offsets range from UTC-12 to UTC+14, so this window contains the whole
  // local day. Equal offsets at both ends mean no clock change to consider.
  const windowStart = day - 14 * HOUR_MS
  const windowEnd = day + DAY_MS + 12 * HOUR_MS
  const before = offsetAt(windowStart)
  const after = offsetAt(windowEnd)
  const change = before === after
    ? Infinity
    : findOffsetChange(windowStart, windowEnd, before, offsetAt)

  let best: number | null = null
  const consider = (t: number): void => {
    if (t > fromMs && (best === null || t < best)) best = t
  }

  for (const h of hours) {
    for (const m of minutes) {
      const local = day + h * HOUR_MS + m * MINUTE_MS
      const early = local - before
      if (early < change) {
        consider(early)
        // Without a clock change the instants ascend: the first hit wins.
        if (change === Infinity) {
          if (best !== null) return best
          continue
        }
      }
      const late = local - after
      const lateExists = late >= change
      if (early < change) {
        // Occurs twice. Fixed times have had their run.
        if (lateExists && isInterval) consider(late)
      } else if (lateExists) {
        consider(late)
      } else if (!isInterval) {
        // Skipped by the clocks. The pre-change offset yields the same amount
        // of elapsed time since midnight, i.e. "later by the size of the gap".
        consider(early)
      }
    }
  }
  return best
}

/** Binary search for the first minute in `(lo, hi]` whose offset is no longer `before`. */
function findOffsetChange(
  lo: number,
  hi: number,
  before: number,
  offsetAt: (utcMs: number) => number,
): number {
  let a = Math.floor(lo / MINUTE_MS)
  let b = Math.ceil(hi / MINUTE_MS)
  while (b - a > 1) {
    const mid = Math.floor((a + b) / 2)
    if (offsetAt(mid * MINUTE_MS) === before) a = mid
    else b = mid
  }
  return b * MINUTE_MS
}

function utcOffset(): number {
  return 0
}

/** Constructing an `Intl.DateTimeFormat` is expensive; there are few distinct zones. */
const zoneReaders: Map<string, (utcMs: number) => number> = new Map()

/**
 * Build a "local minus UTC" offset reader (in ms) for a timezone. Relies on
 * the runtime's bundled ICU data; full-icu Node ships the complete database.
 */
function zoneOffsetReader(timezone: string): (utcMs: number) => number {
  const cached = zoneReaders.get(timezone)
  if (cached) return cached

  let fmt: Intl.DateTimeFormat
  try {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      calendar: 'gregory',
      numberingSystem: 'latn',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    throw new Error(
      `ingenium: invalid cron timezone "${timezone}". ` +
      `Use a valid IANA zone (e.g. "America/Los_Angeles") or "UTC".`,
    )
  }

  const reader = (utcMs: number): number => {
    let year = 1970, month = 1, dom = 1, hour = 0, minute = 0
    for (const p of fmt.formatToParts(utcMs)) {
      switch (p.type) {
        case 'year': year = parseInt(p.value, 10); break
        case 'month': month = parseInt(p.value, 10); break
        case 'day': dom = parseInt(p.value, 10); break
        // Some ICU versions print midnight as "24" even with h23; normalize.
        case 'hour': hour = parseInt(p.value, 10) % 24; break
        case 'minute': minute = parseInt(p.value, 10); break
      }
    }
    return Date.UTC(year, month - 1, dom, hour, minute) - Math.floor(utcMs / MINUTE_MS) * MINUTE_MS
  }
  zoneReaders.set(timezone, reader)
  return reader
}
