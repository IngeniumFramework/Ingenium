import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextFireFrom, parseCronSpec } from '../src/cron/parser.ts'
import { IngeniumCronJob } from '../src/cron/scheduler.ts'

/** Long waits, unusual specs, time zones and clock changes. */

const DAY = 24 * 60 * 60 * 1000

/** Collect `n` consecutive fire times. */
function fires(spec: string, from: string, n: number, tz = 'UTC'): string[] {
  const match = parseCronSpec(spec)
  const out: string[] = []
  let at = new Date(from)
  for (let i = 0; i < n; i++) {
    const next = nextFireFrom(match, at, tz)
    if (!next) break
    out.push(next.toISOString().slice(0, 16))
    at = next
  }
  return out
}

describe('schedules further away than the setTimeout limit', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:30Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('never passes setTimeout a delay it would turn into 1 ms', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout')
    const job = new IngeniumCronJob('0 0 1 7 *', {}, () => {})
    job.start()
    expect(spy).toHaveBeenCalled()
    for (const [, delay] of spy.mock.calls) expect(delay).toBeLessThanOrEqual(2 ** 31 - 1)
    job.stop()
  })

  it('a job 59 days out fires once, on time', async () => {
    const fired: string[] = []
    const job = new IngeniumCronJob('0 0 1 3 *', {}, ({ firedAt }) => { fired.push(firedAt.toISOString()) })
    job.start()
    await vi.advanceTimersByTimeAsync(58 * DAY)
    expect(fired).toEqual([])
    await vi.advanceTimersByTimeAsync(2 * DAY)
    expect(fired).toEqual(['2026-03-01T00:00:00.000Z'])
    job.stop()
  })

  it('does not repeat a slot when the clock is stepped back right after it', async () => {
    const fired: string[] = []
    const job = new IngeniumCronJob('* * * * *', {}, ({ firedAt }) => {
      fired.push(firedAt.toISOString())
    })
    job.start()
    await vi.advanceTimersByTimeAsync(29_000)
    // Fire the timer with a clock that reads 00:01:00.000, then step it back.
    await vi.advanceTimersByTimeAsync(1_000)
    vi.setSystemTime(new Date('2026-01-01T00:00:58Z'))
    await vi.advanceTimersByTimeAsync(3_000)
    expect(fired).toEqual(['2026-01-01T00:01:00.000Z'])
    job.stop()
  })
})

describe('cron job errors', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reports a handler error as a warning', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:30Z'))
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation((() => {}) as never)
    const job = new IngeniumCronJob('* * * * *', { name: 'report' }, async () => { throw new Error('boom') })
    job.start()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(warn).toHaveBeenCalledWith(
      'ingenium: cron job "report" failed: boom',
      expect.objectContaining({ type: 'IngeniumCronWarning' }),
    )
    job.stop()
  })

  it('reports a spec that can never match', () => {
    const warn = vi.spyOn(process, 'emitWarning').mockImplementation((() => {}) as never)
    const job = new IngeniumCronJob('0 0 30 2 *', {}, () => {})
    job.start()
    expect(job.nextRunAt()).toBeNull()
    expect(warn).toHaveBeenCalledOnce()
  })

  it('rejects an unknown timezone at construction', () => {
    expect(() => new IngeniumCronJob('* * * * *', { timezone: 'Mars/Olympus' }, () => {}))
      .toThrow(/invalid cron timezone/)
  })
})

describe('parser strictness', () => {
  it.each(['1-5-9 * * * *', '* * * constructor *', '* * * * toString', '* * * __proto__ *', '1- * * * *'])(
    'rejects %s',
    (spec) => { expect(() => parseCronSpec(spec)).toThrow(/ingenium: /) },
  )
})

describe('day-of-month and day-of-week', () => {
  it('requires both when one of them is a star step', () => {
    // Odd days that are Mondays. June 2026: 1st, 15th, 29th.
    expect(fires('0 0 */2 * 1', '2026-05-31T00:00:00Z', 3)).toEqual([
      '2026-06-01T00:00', '2026-06-15T00:00', '2026-06-29T00:00',
    ])
  })

  it('accepts either when both are explicit', () => {
    expect(fires('0 0 3 * 1', '2026-05-31T00:00:00Z', 3)).toEqual([
      '2026-06-01T00:00', '2026-06-03T00:00', '2026-06-08T00:00',
    ])
  })
})

describe('rare and impossible specs', () => {
  it('finds February 29th', () => {
    expect(fires('0 0 29 2 *', '2026-01-01T00:00:00Z', 1)).toEqual(['2028-02-29T00:00'])
    // 2100 is not a leap year, so this gap is 8 years.
    expect(fires('0 0 29 2 *', '2096-03-01T00:00:00Z', 1)).toEqual(['2104-02-29T00:00'])
  })

  it('answers quickly in a zone that needs Intl', () => {
    const start = performance.now()
    expect(fires('0 0 30 2 *', '2026-01-01T00:00:00Z', 1, 'America/New_York')).toEqual([])
    expect(fires('0 0 29 2 *', '2026-01-01T00:00:00Z', 1, 'America/New_York')).toEqual(['2028-02-29T05:00'])
    // The minute-by-minute search took several seconds for each of these.
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('returns null for an invalid start date', () => {
    expect(nextFireFrom(parseCronSpec('* * * * *'), new Date(NaN))).toBeNull()
  })
})

describe('daylight saving time', () => {
  // New York 2026: 02:00 EST -> 03:00 EDT on March 8; 02:00 EDT -> 01:00 EST on November 1.
  const NY = 'America/New_York'

  it('runs a fixed time that the clocks skip, one gap later', () => {
    expect(fires('30 2 * * *', '2026-03-07T00:00:00Z', 3, NY)).toEqual([
      '2026-03-07T07:30', // 02:30 EST
      '2026-03-08T07:30', // 03:30 EDT
      '2026-03-09T06:30', // 02:30 EDT
    ])
  })

  it('runs a fixed time that occurs twice only once', () => {
    expect(fires('30 1 * * *', '2026-10-31T06:00:00Z', 2, NY)).toEqual([
      '2026-11-01T05:30', // 01:30 EDT, the first of two
      '2026-11-02T06:30', // 01:30 EST
    ])
  })

  it('keeps an interval spec running through both changes', () => {
    expect(fires('*/30 * * * *', '2026-03-08T06:30:00Z', 3, NY)).toEqual([
      '2026-03-08T07:00', '2026-03-08T07:30', '2026-03-08T08:00',
    ])
    expect(fires('*/30 * * * *', '2026-11-01T05:00:00Z', 4, NY)).toEqual([
      '2026-11-01T05:30', '2026-11-01T06:00', '2026-11-01T06:30', '2026-11-01T07:00',
    ])
  })

  it('does not fire twice when a shifted time meets a regular one', () => {
    expect(fires('30 2,3 * * *', '2026-03-08T00:00:00Z', 2, NY)).toEqual([
      '2026-03-08T07:30', '2026-03-09T06:30',
    ])
  })

  it('handles a zone that changes at midnight', () => {
    // Santiago 2026-09-06: 00:00 -04 -> 01:00 -03.
    expect(fires('0 0 * * *', '2026-09-05T12:00:00Z', 2, 'America/Santiago')).toEqual([
      '2026-09-06T04:00', '2026-09-07T03:00',
    ])
  })

  it('handles non-hour offsets', () => {
    expect(fires('0 9 * * *', '2026-05-12T00:00:00Z', 1, 'Asia/Kathmandu')).toEqual(['2026-05-12T03:15'])
  })

  it('agrees with a minute-by-minute scan for interval specs', () => {
    for (const tz of ['Europe/Berlin', 'Australia/Lord_Howe', 'America/St_Johns']) {
      const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', minute: '2-digit', hour: '2-digit' })
      for (const from of ['2026-03-28T20:00:00Z', '2026-04-04T10:00:00Z', '2026-10-24T20:00:00Z', '2026-10-03T10:00:00Z']) {
        const expected: string[] = []
        for (let t = Date.parse(from) + 60_000; expected.length < 60; t += 60_000) {
          if (/:(00|20|40)$/.test(fmt.format(t))) expected.push(new Date(t).toISOString().slice(0, 16))
        }
        expect(fires('*/20 * * * *', from, 60, tz)).toEqual(expected)
      }
    }
  })
})
