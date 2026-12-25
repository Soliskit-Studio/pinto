// Compare the mutation floors in a pull request's tested merge commit with
// its first parent. Floors follow named shards through ordinary line shifts.
// A retired ranged shard needs an explicit split into new, equally protected
// slices over the same lines and mutator families.
import { readFileSync } from 'node:fs'
import { isRecord } from './mutation-shared.mjs'

/** @typedef {{file: string, range: [number, number] | null, families: string}} Target */
/** @typedef {{targets: Map<string, Target>, floors: Map<string, number>, splits: Map<string, string[]>}} Policy */

/** @param {unknown} value @returns {value is string[]} */
function names(value) {
  return (
    Array.isArray(value) &&
    value.every(
      (name) => typeof name === 'string' && /^[a-zA-Z0-9_-]+$/.test(name)
    ) &&
    new Set(value).size === value.length
  )
}

/** @param {unknown} matrix @param {unknown} minimums @param {string} side @returns {Policy} */
function policy(matrix, minimums, side) {
  if (
    !isRecord(matrix) ||
    !Array.isArray(matrix.include) ||
    matrix.include.length === 0 ||
    !isRecord(minimums)
  ) {
    throw new Error(
      `${side}: expected a nonempty mutation matrix and floor table`
    )
  }
  /** @type {Map<string, Target>} */
  const targets = new Map()
  /** @type {Map<string, number>} */
  const floors = new Map()
  /** @type {Map<string, string[]>} */
  const splits = new Map()
  /** @type {unknown[]} */
  const entries = matrix.include
  for (const row of entries) {
    if (
      !isRecord(row) ||
      typeof row.shard !== 'string' ||
      !names([row.shard]) ||
      targets.has(row.shard) ||
      typeof row.mutate !== 'string'
    ) {
      throw new Error(`${side}: invalid or duplicate shard`)
    }
    const match = /^([\w./-]+)(?::([1-9]\d*)-([1-9]\d*))?$/.exec(row.mutate)
    const file = match?.[1]
    const rangeStart = match?.at(2)
    const start = Number(rangeStart)
    const end = Number(match?.at(3))
    if (
      !file ||
      (rangeStart !== undefined &&
        (!Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) ||
          start > end))
    ) {
      throw new Error(`${side}: invalid mutation target for ${row.shard}`)
    }
    const selectedFamilies = row.mutators
    if (
      selectedFamilies !== undefined &&
      (!names(selectedFamilies) || selectedFamilies.length === 0)
    ) {
      throw new Error(`${side}: invalid mutator families for ${row.shard}`)
    }
    const score = Object.hasOwn(minimums, row.shard)
      ? minimums[row.shard]
      : undefined
    if (
      typeof score !== 'number' ||
      !Number.isFinite(score) ||
      score < 0 ||
      score > 100
    ) {
      throw new Error(
        `${side}: expected a floor from 0 to 100 for ${row.shard}`
      )
    }
    floors.set(row.shard, score)
    targets.set(row.shard, {
      file,
      range: rangeStart === undefined ? null : [start, end],
      families:
        selectedFamilies === undefined
          ? '*'
          : [...selectedFamilies].sort().join(',')
    })
  }
  for (const key of Object.keys(minimums)) {
    if (!targets.has(key))
      throw new Error(`${side}: floor has no shard: ${key}`)
  }
  const rawSplits = matrix.floorSplits === undefined ? {} : matrix.floorSplits
  if (!isRecord(rawSplits))
    throw new Error(`${side}: floorSplits is not an object`)
  for (const [old, replacements] of Object.entries(rawSplits)) {
    if (!names([old]) || !names(replacements) || replacements.length < 2) {
      throw new Error(
        `${side}: ${old} must split into at least two distinct new shard names`
      )
    }
    splits.set(old, replacements)
  }
  return { targets, floors, splits }
}

/** @param {Policy} base @param {Policy} head */
function check(base, head) {
  for (const [old, replacements] of base.splits) {
    if (JSON.stringify(head.splits.get(old)) !== JSON.stringify(replacements)) {
      throw new Error(`Keep the recorded floor split for ${old}`)
    }
  }
  for (const old of head.splits.keys()) {
    if (
      !base.splits.has(old) &&
      (!base.targets.has(old) || head.targets.has(old))
    ) {
      throw new Error(`Floor split ${old} must retire an existing shard`)
    }
  }
  const replacementsUsed = new Set()
  for (const [shard, before] of base.targets) {
    const current = head.targets.get(shard)
    const floor = base.floors.get(shard) ?? Infinity
    if (current) {
      if (
        current.file !== before.file ||
        current.families !== before.families ||
        Boolean(current.range) !== Boolean(before.range)
      ) {
        throw new Error(
          `${shard} changed its file or mutation scope; keep the floor with the original scope`
        )
      }
      if ((head.floors.get(shard) ?? -Infinity) < floor) {
        throw new Error(
          `${shard} lowers its mutation minimum below ${String(floor)}`
        )
      }
      continue
    }
    const split = !base.splits.has(shard) ? head.splits.get(shard) : undefined
    if (!before.range || !split) {
      throw new Error(
        `${shard} was removed or renamed; keep it or record a complete line split in floorSplits`
      )
    }
    const ranges = split
      .map((replacement) => {
        const target = head.targets.get(replacement)
        if (
          !target?.range ||
          target.file !== before.file ||
          target.families !== before.families ||
          base.targets.has(replacement) ||
          replacementsUsed.has(replacement)
        ) {
          throw new Error(
            `${shard}: ${replacement} is not a distinct new slice of the same file and families`
          )
        }
        if ((head.floors.get(replacement) ?? -Infinity) < floor) {
          throw new Error(
            `${replacement} must keep ${shard}'s mutation minimum of ${String(floor)}`
          )
        }
        replacementsUsed.add(replacement)
        return target.range
      })
      .sort((a, b) => a[0] - b[0])
    let line = before.range[0]
    for (const [start, end] of ranges) {
      if (start !== line || end > before.range[1])
        throw new Error(
          `${shard}: replacement slices must cover the old range with no gaps or overlap`
        )
      line = end + 1
    }
    if (line !== before.range[1] + 1)
      throw new Error(
        `${shard}: replacement slices leave part of the old range uncovered`
      )
  }
}

const [baseMatrix, baseFloors] = process.argv.slice(2)
if (!baseMatrix || !baseFloors)
  throw new Error(
    'Usage: check-mutation-minimums.mjs <base-matrix> <base-minimums>'
  )
/** @param {string} path @returns {unknown} */
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
try {
  const base = policy(json(baseMatrix), json(baseFloors), 'Base')
  const head = policy(
    json('.github/mutation-ranges.json'),
    json('.github/mutation-minimums.json'),
    'Pull request'
  )
  check(base, head)
  console.log(
    `Kept or raised all ${String(base.floors.size)} base mutation minimums.`
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
