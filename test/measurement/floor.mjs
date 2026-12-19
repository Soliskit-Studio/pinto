// The browser coverage floor. The 100% gate in npm test measures src/ only,
// so the browser files in public/ are held to the floor in
// browser-floor.json instead: the measured share of each file's lines and
// functions may not fall below it, and the floor itself may not fall below
// the base branch's. Branch counts vary between runs of the same code, so
// branch coverage is reported but not held to a floor.

/** @typedef {{ covered: number, total: number, measurable?: boolean }} Count */
/** @typedef {{ lines: Count, branches: Count, functions: Count }} FileSummary */
/** @typedef {{ lines: number, functions: number | null }} FileFloor */

export const metrics = /** @type {const} */ (['lines', 'functions'])

/**
 * The covered share as a percentage, rounded down to two decimals, or null
 * when the file has nothing of that kind to measure.
 * @param {Count} count
 * @returns {number | null}
 */
export function percent(count) {
  if (count.measurable === false || count.total === 0) return null
  return Math.floor((count.covered / count.total) * 10_000) / 100
}

/**
 * The floor that matches a measurement exactly.
 * @param {Record<string, FileSummary | undefined>} summary
 * @param {string[]} files
 * @returns {Record<string, FileFloor>}
 */
export function floorFor(summary, files) {
  /** @type {Record<string, FileFloor>} */
  const floor = {}
  for (const file of files) {
    const s = summary[file]
    if (!s) continue
    floor[file] = {
      lines: percent(s.lines) ?? 0,
      functions: percent(s.functions)
    }
  }
  return floor
}

/**
 * Each file's branch coverage, for the report only.
 * @param {Record<string, FileSummary | undefined>} summary
 * @param {string[]} files
 * @returns {Record<string, number | null>}
 */
export function branchCoverage(summary, files) {
  /** @type {Record<string, number | null>} */
  const coverage = {}
  for (const file of files) {
    const s = summary[file]
    if (s) coverage[file] = percent(s.branches)
  }
  return coverage
}

/**
 * Line numbers written as ranges, such as "3-5, 9".
 * @param {number[]} lines sorted ascending
 * @returns {string}
 */
export function lineRanges(lines) {
  /** @type {string[]} */
  const parts = []
  let i = 0
  while (i < lines.length) {
    const start = lines[i]
    let end = start
    while (i + 1 < lines.length && lines[i + 1] === end + 1) {
      i += 1
      end = lines[i]
    }
    parts.push(
      start === end ? String(start) : `${String(start)}-${String(end)}`
    )
    i += 1
  }
  return parts.join(', ')
}

/**
 * Every way the measurement falls short of the floor. Each browser file
 * needs a floor, and each floored file needs a measurement.
 * @param {Record<string, FileSummary | undefined>} summary
 * @param {Record<string, FileFloor>} floor
 * @param {string[]} files
 * @returns {string[]}
 */
export function shortfalls(summary, floor, files) {
  /** @type {string[]} */
  const problems = []
  for (const file of files) {
    if (!Object.hasOwn(floor, file)) problems.push(`${file}: no floor set`)
  }
  for (const [file, fileFloor] of Object.entries(floor)) {
    const s = summary[file]
    if (!s) {
      problems.push(`${file}: not measured`)
      continue
    }
    for (const metric of metrics) {
      const wanted = fileFloor[metric]
      if (wanted === null) continue
      const measured = percent(s[metric])
      if (measured === null ? wanted > 0 : measured < wanted) {
        problems.push(
          `${file}: ${metric} ${String(measured ?? 'n/a')}% is below the floor of ${String(wanted)}%`
        )
      }
    }
  }
  return problems
}

/**
 * Every value the new floor lowers from the base floor, including a file it
 * drops and a measured value it turns off.
 * @param {Record<string, FileFloor>} base
 * @param {Record<string, FileFloor>} head
 * @returns {string[]}
 */
export function lowered(base, head) {
  /** @type {string[]} */
  const problems = []
  for (const [file, baseFloor] of Object.entries(base)) {
    const headFloor = /** @type {FileFloor | undefined} */ (head[file])
    if (!headFloor) {
      problems.push(`${file}: floor removed`)
      continue
    }
    for (const metric of metrics) {
      const was = baseFloor[metric]
      const now = headFloor[metric]
      if (was !== null && (now === null || now < was)) {
        problems.push(
          `${file}: ${metric} floor lowered from ${String(was)}% to ${now === null ? 'none' : `${String(now)}%`}`
        )
      }
    }
  }
  return problems
}
