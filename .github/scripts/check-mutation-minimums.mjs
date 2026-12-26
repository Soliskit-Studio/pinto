// Compare the mutation floors and shard test lists in a pull request's tested
// merge commit with its first parent. A shard keeps every test file it ran.
// Floors follow named shards through ordinary line shifts.
// A retired ranged shard needs an explicit split into new, equally protected
// slices over the same lines and mutator families.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isRecord } from './mutation-shared.mjs'

/** @typedef {{file: string, range: [number, number] | null, families: string, tests: string[]}} Target */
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
    const tests = row.tests ?? ''
    if (typeof tests !== 'string') {
      throw new Error(`${side}: invalid test files for ${row.shard}`)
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
          : [...selectedFamilies].sort().join(','),
      tests: tests.split(/\s+/).filter(Boolean)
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

/** @typedef {{ oldLeft: number, oldRight: number, newLeft: number, newRight: number }} Hunk */

/** @param {string} revision @param {string} file */
function sourceEntry(revision, file) {
  const entry = execFileSync(
    'git',
    ['--literal-pathspecs', 'ls-tree', '--full-tree', revision, '--', file],
    { encoding: 'utf8' }
  ).trim()
  const [object, path] = entry.split('\t')
  if (
    !object ||
    !/^100(?:644|755) blob [0-9a-f]{40}$/.test(object) ||
    path !== file
  ) {
    throw new Error(
      `${file}: expected a regular source file in the tested tree`
    )
  }
  return object
}

/** @param {string} revision @returns {Map<string, string>} */
function renames(revision) {
  const fields = execFileSync(
    'git',
    ['diff', '--name-status', '--find-renames', '-z', revision, 'HEAD'],
    { encoding: 'utf8' }
  ).split('\0')
  /** @type {Map<string, string>} */
  const moved = new Map()
  let i = 0
  while (i + 1 < fields.length) {
    const renamed = fields[i]?.startsWith('R')
    const from = fields[i + 1]
    const to = fields[i + 2]
    if (renamed && from && to) moved.set(from, to)
    i += renamed ? 3 : 2
  }
  return moved
}

/** @param {string} file */
function inHead(file) {
  return (
    execFileSync(
      'git',
      ['--literal-pathspecs', 'ls-tree', '--full-tree', 'HEAD', '--', file],
      { encoding: 'utf8' }
    ) !== ''
  )
}

// A test file leaves a shard only by leaving the repository. A renamed file
// stays listed under its new name.
/** @param {string} shard @param {Target} before @param {Target} current @param {Map<string, string>} moved */
function keepTests(shard, before, current, moved) {
  for (const file of before.tests) {
    const expected = inHead(file) ? file : moved.get(file)
    if (expected && !current.tests.includes(expected)) {
      throw new Error(
        `${shard} no longer runs ${expected}; keep every test file the base branch runs`
      )
    }
  }
}

/** @param {string} revision @param {string} file @returns {Hunk[]} */
function sourceHunks(revision, file) {
  const patch = execFileSync(
    'git',
    [
      '--literal-pathspecs',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-renames',
      '--no-color',
      '--text',
      '--unified=0',
      revision,
      'HEAD',
      '--',
      file
    ],
    { encoding: 'utf8' }
  )
  const hunks = [
    ...patch.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)
  ].map((match) => {
    const oldCount = Number(match.at(2) ?? 1)
    const newCount = Number(match.at(4) ?? 1)
    const oldLeft = Number(match[1]) - (oldCount === 0 ? 0 : 1)
    const newLeft = Number(match[3]) - (newCount === 0 ? 0 : 1)
    return {
      oldLeft,
      oldRight: oldLeft + oldCount,
      newLeft,
      newRight: newLeft + newCount
    }
  })
  if (hunks.length === 0)
    throw new Error(`${file}: source changed without a usable line diff`)
  return hunks
}

// A cut counts lines to its left, so 0 precedes the first line. A boundary
// insert may belong on either side. A cut inside rewritten lines has no
// unambiguous match and needs separate review rather than guessing.
/** @param {Hunk[]} hunks @param {number} oldCut @param {number} newCut */
function followsCut(hunks, oldCut, newCut) {
  let shift = 0
  for (const h of hunks) {
    if (oldCut < h.oldLeft) break
    if (oldCut === h.oldLeft && oldCut === h.oldRight) {
      return newCut === h.newLeft || newCut === h.newRight
    }
    if (oldCut === h.oldLeft) return newCut === h.newLeft
    if (oldCut === h.oldRight) return newCut === h.newRight
    if (oldCut < h.oldRight) return false
    shift = h.newRight - h.oldRight
  }
  return newCut === oldCut + shift
}

/** @param {Policy} base @param {Policy} head @param {string} revision */
function check(base, head, revision) {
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
  /** @type {Map<string, boolean>} */
  const changes = new Map()
  /** @param {string} file */
  function sourceChanged(file) {
    const changed =
      changes.get(file) ??
      sourceEntry(revision, file) !== sourceEntry('HEAD', file)
    changes.set(file, changed)
    return changed
  }
  /** @type {Map<string, Hunk[]>} */
  const fileHunks = new Map()
  /** @param {string} file */
  function hunksFor(file) {
    if (!sourceChanged(file)) return []
    const hunks = fileHunks.get(file) ?? sourceHunks(revision, file)
    fileHunks.set(file, hunks)
    return hunks
  }
  const moved = renames(revision)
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
      if (before.range && current.range) {
        const hunks = hunksFor(before.file)
        const [start, end] = before.range
        const [newStart, newEnd] = current.range
        const tailFollows =
          end === 99999 || newEnd === 99999
            ? end === newEnd
            : followsCut(hunks, end, newEnd)
        if (!followsCut(hunks, start - 1, newStart - 1) || !tailFollows) {
          throw new Error(
            `${shard} moves its mutation range without matching source edits`
          )
        }
      }
      keepTests(shard, before, current, moved)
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
    if (sourceChanged(before.file)) {
      throw new Error(
        `${shard}: split the range and edit its source in separate pull requests`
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
        keepTests(replacement, before, target, moved)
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

const [baseMatrix, baseFloors, revision] = process.argv.slice(2)
if (!baseMatrix || !baseFloors || !revision || !/^[0-9a-f]{40}$/.test(revision))
  throw new Error(
    'Usage: check-mutation-minimums.mjs <base-matrix> <base-minimums> <base-commit>'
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
  check(base, head, revision)
  console.log(
    `Kept or raised all ${String(base.floors.size)} base mutation minimums and kept their test files.`
  )
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
