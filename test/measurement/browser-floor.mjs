// Checks the browser files against the coverage floor. Runs the existing
// measurement over the regular suite, reads its report and fails if any file
// in public/ falls below its line or function floor in browser-floor.json.
// Branch coverage and the lines no test reached are printed for reference.
// With --base, it also fails if the floor lowers any value from that file, so
// the floor only goes up.
//
// Usage: node test/measurement/browser-floor.mjs [--base <floor.json>]
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { browserFiles } from './filelists.mjs'
import {
  branchCoverage,
  floorFor,
  lineRanges,
  lowered,
  shortfalls
} from './floor.mjs'

const here = fileURLToPath(new URL('.', import.meta.url))
const args = process.argv.slice(2)
const baseIndex = args.indexOf('--base')
const basePath = baseIndex === -1 ? undefined : args[baseIndex + 1]

/**
 * @param {string} path
 * @returns {Record<string, import('./floor.mjs').FileFloor>}
 */
function readFloor(path) {
  /** @type {unknown} */
  const parsed = JSON.parse(readFileSync(path, 'utf8'))
  return /** @type {Record<string, import('./floor.mjs').FileFloor>} */ (parsed)
}

const outDir = mkdtempSync(join(tmpdir(), 'pinto-browser-floor-'))
const run = spawnSync(
  process.execPath,
  [join(here, 'run.mjs'), '--out', outDir],
  { stdio: 'inherit' }
)
if (run.status !== 0) {
  console.error(`measurement failed with exit ${String(run.status)}`)
  process.exit(1)
}

/** @type {unknown} */
const parsedReport = JSON.parse(
  readFileSync(join(outDir, 'report.json'), 'utf8')
)
const report =
  /** @type {{ files: Record<string, import('./floor.mjs').FileSummary | undefined> }} */ (
    parsedReport
  )
const files = browserFiles().map((f) => f.rel)
const floor = readFloor(join(here, 'browser-floor.json'))
const measured = floorFor(report.files, files)
console.log('measured browser coverage, in percent:')
console.log(JSON.stringify(measured, null, 2))
console.log('branch coverage, in percent (reported, not floored):')
console.log(JSON.stringify(branchCoverage(report.files, files), null, 2))
/** @type {unknown} */
const parsedMissed = JSON.parse(
  readFileSync(join(outDir, 'missed-lines.json'), 'utf8')
)
const missed = /** @type {Record<string, number[] | undefined>} */ (
  parsedMissed
)
console.log('lines no test reached:')
for (const file of files) {
  const lines = missed[file] ?? []
  if (lines.length > 0) console.log(`${file}: ${lineRanges(lines)}`)
}

const problems = shortfalls(report.files, floor, files)
if (basePath !== undefined)
  problems.push(...lowered(readFloor(basePath), floor))
if (problems.length > 0) {
  for (const problem of problems) console.error(problem)
  process.exit(1)
}
console.log(`all ${String(files.length)} browser files meet the floor`)
