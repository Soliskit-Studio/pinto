import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const checker = fileURLToPath(
  new URL('../.github/scripts/check-mutation-minimums.mjs', import.meta.url)
)
const old = { shard: 'startup', mutate: 'src/index.ts:1-10' }
const first = { shard: 'startup-first', mutate: 'src/index.ts:1-4' }
const last = { shard: 'startup-last', mutate: 'src/index.ts:5-10' }
const oldFloors = { startup: 65 }
const floorSplits = { startup: [first.shard, last.shard] }
const sourceLines = Array.from(
  { length: 10 },
  (_, i) => `source line ${String(i + 1)}\n`
).join('')

function run(
  t: TestContext,
  matrix: unknown,
  floors: unknown,
  baseMatrix: unknown = { include: [old] },
  baseFloors: unknown = oldFloors,
  source?: { before: string; after: string; binary?: boolean }
) {
  const dir = mkdtempSync(join(tmpdir(), 'pinto-mutation-minimums-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const write = (path: string, value: unknown) => {
    writeFileSync(join(dir, path), JSON.stringify(value))
  }
  mkdirSync(join(dir, '.github'))
  write('base-ranges.json', baseMatrix)
  write('base-minimums.json', baseFloors)
  write('.github/mutation-ranges.json', matrix)
  write('.github/mutation-minimums.json', floors)
  const git = (...args: string[]) =>
    execFileSync('git', args, {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }).trim()
  git('init', '--quiet')
  git('config', 'user.name', 'Floor fixture')
  git('config', 'user.email', 'fixture@example.invalid')
  mkdirSync(join(dir, 'src'))
  writeFileSync(join(dir, 'src/index.ts'), source?.before ?? sourceLines)
  git('add', 'src/index.ts')
  if (source?.binary) {
    writeFileSync(join(dir, '.gitattributes'), 'src/index.ts -diff\n')
    git('add', '.gitattributes')
  }
  git('commit', '--quiet', '--message=Base fixture')
  const baseSha = git('rev-parse', 'HEAD')
  writeFileSync(join(dir, 'src/index.ts'), source?.after ?? sourceLines)
  git('add', 'src/index.ts')
  git('commit', '--quiet', '--allow-empty', '--message=Head fixture')
  const result = spawnSync(
    process.execPath,
    [checker, 'base-ranges.json', 'base-minimums.json', baseSha],
    { cwd: dir, encoding: 'utf8' }
  )
  assert.ifError(result.error)
  return result
}

void test('mutation minimums can increase while a shard follows shifted source lines', (t) => {
  const result = run(
    t,
    { include: [{ ...old, mutate: 'src/index.ts:2-11' }] },
    { startup: 70 },
    { include: [old] },
    oldFloors,
    { before: sourceLines, after: `new first line\n${sourceLines}` }
  )
  assert.equal(result.status, 0, result.stderr)
})

void test('same-file shards cannot trade their line ranges or hide the trade with an unrelated edit', (t) => {
  const base = { include: [first, last] }
  const floors = { 'startup-first': 65, 'startup-last': 25 }
  const swapped = {
    include: [
      { ...first, mutate: last.mutate },
      { ...last, mutate: first.mutate }
    ]
  }
  for (const after of [sourceLines, `${sourceLines}unrelated new line\n`]) {
    const result = run(t, swapped, floors, base, floors, {
      before: sourceLines,
      after
    })
    assert.equal(result.status, 1)
    assert.match(
      result.stderr,
      /moves its mutation range without matching source edits/u
    )
  }
})

void test('shard boundaries must still follow old lines when the matrix appears unchanged', (t) => {
  const matrix = { include: [first, last] }
  const floors = { 'startup-first': 65, 'startup-last': 25 }
  const shiftedSource = `new first line\n${sourceLines.replace('source line 10\n', '')}`
  const result = run(t, matrix, floors, matrix, floors, {
    before: sourceLines,
    after: shiftedSource
  })
  assert.equal(result.status, 1)
  assert.match(
    result.stderr,
    /moves its mutation range without matching source edits/u
  )
})

void test('a split cannot use old numeric coordinates while changing the source', (t) => {
  const result = run(
    t,
    { include: [first, last], floorSplits },
    { 'startup-first': 65, 'startup-last': 65 },
    { include: [old] },
    oldFloors,
    { before: sourceLines, after: `new first line\n${sourceLines}` }
  )
  assert.equal(result.status, 1)
  assert.match(
    result.stderr,
    /split the range and edit its source in separate pull requests/u
  )
})

void test('Git binary diff attributes cannot hide a changed mutation range or split source', (t) => {
  const source = {
    before: sourceLines,
    after: `new first line\n${sourceLines.replace('source line 10\n', '')}`,
    binary: true
  }
  const matrix = { include: [first, last] }
  const floors = { 'startup-first': 65, 'startup-last': 25 }
  const unchangedCoordinates = run(t, matrix, floors, matrix, floors, source)
  assert.equal(unchangedCoordinates.status, 1)
  assert.match(
    unchangedCoordinates.stderr,
    /moves its mutation range without matching source edits/u
  )
  const split = run(
    t,
    { ...matrix, floorSplits },
    { ...floors, 'startup-last': 65 },
    { include: [old] },
    oldFloors,
    source
  )
  assert.equal(split.status, 1)
  assert.match(
    split.stderr,
    /split the range and edit its source in separate pull requests/u
  )
})

void test('a pull request cannot lower an existing mutation minimum', (t) => {
  const result = run(t, { include: [old] }, { startup: 64.9 })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /startup lowers its mutation minimum below 65/u)
})

void test('a missing floor fails on either side of the comparison', (t) => {
  const emptyBase = run(
    t,
    { include: [old] },
    oldFloors,
    { include: [old] },
    {}
  )
  assert.equal(emptyBase.status, 1)
  assert.match(emptyBase.stderr, /Base: expected a floor/u)
  const emptyHead = run(t, { include: [old] }, {})
  assert.equal(emptyHead.status, 1)
  assert.match(emptyHead.stderr, /Pull request: expected a floor/u)
})

void test('dropping or renaming a shard cannot hide a lower minimum', (t) => {
  const other = { shard: 'other', mutate: 'src/other.ts' }
  const removed = run(
    t,
    { include: [other] },
    { other: 40 },
    { include: [old, other] },
    { ...oldFloors, other: 40 }
  )
  assert.equal(removed.status, 1)
  assert.match(removed.stderr, /startup was removed or renamed/u)
  const renamed = run(
    t,
    { include: [{ ...old, shard: 'renamed' }] },
    { renamed: 10 }
  )
  assert.equal(renamed.status, 1)
  assert.match(renamed.stderr, /startup was removed or renamed/u)
})

void test('reusing a name on a different source file or mutator family is rejected', (t) => {
  const different = run(
    t,
    { include: [{ ...old, mutate: 'src/other.ts:1-10' }] },
    oldFloors
  )
  assert.equal(different.status, 1)
  assert.match(different.stderr, /changed its file or mutation scope/u)
  const narrower = run(
    t,
    { include: [{ ...old, mutators: ['StringLiteral'] }] },
    oldFloors
  )
  assert.equal(narrower.status, 1)
  assert.match(narrower.stderr, /changed its file or mutation scope/u)
})

void test('a recorded split inherits the old minimum in each new slice', (t) => {
  const result = run(
    t,
    { include: [last, first], floorSplits },
    { 'startup-first': 65, 'startup-last': 72 }
  )
  assert.equal(result.status, 0, result.stderr)
  const lowered = run(
    t,
    { include: [first, last], floorSplits },
    { 'startup-first': 65, 'startup-last': 64.9 }
  )
  assert.equal(lowered.status, 1)
  assert.match(
    lowered.stderr,
    /startup-last must keep startup's mutation minimum of 65/u
  )
})

void test('a recorded split cannot skip lines, overlap, or leave the old tail uncovered', (t) => {
  for (const mutate of [
    'src/index.ts:6-10',
    'src/index.ts:4-10',
    'src/index.ts:5-9'
  ]) {
    const result = run(
      t,
      { include: [first, { ...last, mutate }], floorSplits },
      { 'startup-first': 65, 'startup-last': 65 }
    )
    assert.equal(result.status, 1)
    assert.match(
      result.stderr,
      /no gaps or overlap|part of the old range uncovered/u
    )
  }
})
