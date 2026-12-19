import assert from 'node:assert/strict'
import { test } from 'node:test'
import { floorFor, lowered, percent, shortfalls } from './measurement/floor.mjs'

const summary = {
  'public/a.js': {
    lines: { covered: 2, total: 3 },
    branches: { covered: 1, total: 2 },
    functions: { covered: 1, total: 1 }
  },
  'public/b.js': {
    lines: { covered: 4, total: 4 },
    branches: { covered: 0, total: 0 },
    functions: { covered: 0, total: 0, measurable: false }
  }
}
const files = ['public/a.js', 'public/b.js']

void test('percent rounds down to two decimals and has none for nothing to measure', () => {
  assert.equal(percent({ covered: 2, total: 3 }), 66.66)
  assert.equal(percent({ covered: 3, total: 3 }), 100)
  assert.equal(percent({ covered: 0, total: 0 }), null)
  assert.equal(percent({ covered: 0, total: 0, measurable: false }), null)
})

void test('the floor for a measurement is met by that measurement', () => {
  const floor = floorFor(summary, files)
  assert.deepEqual(floor, {
    'public/a.js': { lines: 66.66, branches: 50, functions: 100 },
    'public/b.js': { lines: 100, branches: 0, functions: null }
  })
  assert.deepEqual(shortfalls(summary, floor, files), [])
})

void test('a file below its floor fails, for each kind of count', () => {
  const floor = {
    'public/a.js': { lines: 70, branches: 50.01, functions: 100 },
    'public/b.js': { lines: 100, branches: 0, functions: 1 }
  }
  assert.deepEqual(shortfalls(summary, floor, files), [
    'public/a.js: lines 66.66% is below the floor of 70%',
    'public/a.js: branches 50% is below the floor of 50.01%',
    'public/b.js: functions n/a% is below the floor of 1%'
  ])
})

void test('a browser file with no floor, and a floor with no measurement, both fail', () => {
  const floor = {
    'public/a.js': { lines: 0, branches: 0, functions: 0 },
    'public/gone.js': { lines: 0, branches: 0, functions: 0 }
  }
  assert.deepEqual(shortfalls(summary, floor, files), [
    'public/b.js: no floor set',
    'public/gone.js: not measured'
  ])
})

void test('the floor may rise or stay but not fall from the base', () => {
  const base = {
    'public/a.js': { lines: 60, branches: 50, functions: 100 },
    'public/b.js': { lines: 100, branches: 0, functions: null }
  }
  assert.deepEqual(lowered(base, base), [])
  assert.deepEqual(
    lowered(base, {
      'public/a.js': { lines: 70, branches: 50, functions: 100 },
      'public/b.js': { lines: 100, branches: 0, functions: 5 }
    }),
    []
  )
  assert.deepEqual(
    lowered(base, {
      'public/a.js': { lines: 59.99, branches: 50, functions: null }
    }),
    [
      'public/a.js: lines floor lowered from 60% to 59.99%',
      'public/a.js: functions floor lowered from 100% to none',
      'public/b.js: floor removed'
    ]
  )
})
