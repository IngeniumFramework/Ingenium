// Turns the findings of a run into the text the command prints.

import { DOCS, type Finding, type Severity } from './model.ts'
import { printable } from './text.ts'

export interface ReportInput {
  target: string
  write: boolean
  typescript: string
  expressRange: string | undefined
  scanned: number
  changed: { path: string; created: boolean }[]
  counts: { bindings: number; routes: number; middleware: number; errorHandlers: number; fallbacks: number }
  findings: Finding[]
  /** Files and links the walk left out, each with the reason. */
  skipped: { path: string; why: string }[]
  /** Whether this run converted anything, as opposed to only reading an app that is already migrated. */
  converted: boolean
  manifestChanged: boolean
}

const TITLES: Record<Severity, string> = {
  blocker: 'Needs a manual change: left as Express code, or cannot run as it is',
  difference: 'Converted, but answers differently from Express',
  review: 'Converted without being checked: look at these',
  todo: 'Stage 2: still behind the compat shim, to port to native handlers',
}

const ORDER: Severity[] = ['blocker', 'difference', 'review', 'todo']

function byPlace(a: Finding, b: Finding): number {
  // App-wide entries (no file) go last within their section.
  if ((a.file === '') !== (b.file === '')) return a.file === '' ? 1 : -1
  return a.file < b.file
    ? -1
    : a.file > b.file
      ? 1
      : a.line - b.line || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
}

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`
}

/**
 * Everything that is printed and comes from the project goes through
 * `printable`: paths, the Express range of package.json, and messages, which
 * quote names and string literals of the source.
 */
export function renderReport(raw: ReportInput): string {
  const input: ReportInput = {
    ...raw,
    target: printable(raw.target),
    typescript: printable(raw.typescript),
    expressRange: raw.expressRange === undefined ? undefined : printable(raw.expressRange),
    changed: raw.changed.map((file) => ({ ...file, path: printable(file.path) })),
    skipped: raw.skipped.map((file) => ({ path: printable(file.path), why: printable(file.why) })),
    findings: raw.findings.map((finding) => ({
      ...finding,
      file: printable(finding.file),
      message: printable(finding.message),
    })),
  }
  const out: string[] = []
  const line = (text = ''): void => {
    out.push(text)
  }

  line(`ingenium migrate: ${input.target}${input.write ? '' : ' (dry run, nothing is written)'}`)
  line(
    `  Express ${input.expressRange ?? '(version not found in package.json)'}; parsed with ${input.typescript}`,
  )
  line()

  const created = input.changed.filter((file) => file.created)
  const verb = input.write ? '' : 'would be '
  line('Stage 1: mechanical conversion')
  line(
    `  ${plural(input.scanned, 'file')} read, ${plural(input.changed.length - created.length, 'file')} ${verb}changed` +
      (created.length > 0 ? `, ${created.map((file) => file.path).join(', ')} ${verb}added` : ''),
  )
  const c = input.counts
  if (input.converted) {
    line(
      `  ${verb}converted: ${plural(c.bindings, 'app or router', 'apps and routers')}, ${plural(c.routes, 'route')}, ` +
        `${plural(c.middleware, 'middleware', 'middleware')}, ${plural(c.fallbacks, 'fallback')}, ${plural(c.errorHandlers, 'error handler')}`,
    )
  } else {
    line('  nothing to convert')
  }
  for (const file of input.skipped) line(`  skipped ${file.path}: ${file.why}`)
  line()

  for (const severity of ORDER) {
    const group = input.findings.filter((finding) => finding.severity === severity).sort(byPlace)
    if (group.length === 0) continue
    line(`${TITLES[severity]} (${group.length})`)
    for (const finding of group) {
      const place = finding.file === '' ? 'whole app' : `${finding.file}:${finding.line}`
      line(`  ${place}  ${finding.code}`)
      line(`      ${finding.message}`)
      line(`      see ${finding.doc}`)
    }
    line()
  }
  if (!input.converted && input.findings.some((finding) => finding.severity === 'todo')) {
    line(`What differs from Express while code is behind the shim: ${DOCS.differences}`)
    line()
  }

  const blockers = input.findings.filter((finding) => finding.severity === 'blocker').length
  if (input.changed.length === 0) {
    line('No changes.')
  } else if (input.write) {
    line(`Wrote ${input.changed.map((file) => file.path).join(', ')}.`)
    if (input.manifestChanged)
      line('Dependencies were added to package.json and not installed: run your package manager.')
  } else {
    line('Run again with --write to apply the diff below.')
  }
  if (blockers > 0) {
    line(
      `${plural(blockers, 'place')} ${blockers === 1 ? 'needs' : 'need'} a manual change. The app does not work as before until ${blockers === 1 ? 'it is' : 'they are'} done.`,
    )
    // Said once more at the end, where a reader who skipped the list still sees it.
    line(
      'Code that was left as it is fails on Ingenium instead of letting a request through. Do not deploy before this command exits with 0.',
    )
  }
  return out.join('\n') + '\n'
}
