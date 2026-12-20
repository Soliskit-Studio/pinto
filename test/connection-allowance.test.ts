import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  fullRoomSignalBurst,
  joinAllowance,
  limitSignal,
  signalAllowance
} from '../src/connection-allowance.ts'

void test('the oldest join opens a place only after its full window', () => {
  const join = joinAllowance(2, 10)
  assert.equal(join(0), true)
  assert.equal(join(2), true)
  assert.equal(join(9), false)
  assert.equal(join(10), true)
  assert.equal(join(11), false)
  assert.equal(join(12), true)
  assert.equal(join(40), true)
})

void test('a full-room budget covers a description and candidate for each other member', () => {
  const two = fullRoomSignalBurst(2, 12)
  const four = fullRoomSignalBurst(4, 12)
  assert.equal(two, 24)
  assert.equal(four, 72)
  const take = signalAllowance(four, 10)
  for (let i = 0; i < 6; i++) assert.equal(take(0, 12), true)
  assert.equal(take(0, 1), false)
})

void test('signal allowance recovers a proportional share but not more than a burst', () => {
  const signal = signalAllowance(20, 10)
  assert.equal(signal(0, 20), true)
  assert.equal(signal(0, 1), false)
  assert.equal(signal(2, 5), false)
  assert.equal(signal(2, 4), true)
  assert.equal(signal(4, 4), true)
  assert.equal(signal(4, 1), false)
  assert.equal(signal(100, 21), false)
  assert.equal(signal(100, 20), true)
})

void test('the signal policy checks events only when their minimum fits', () => {
  const refused: string[] = []
  const read: unknown[] = []
  const check = limitSignal(
    signalAllowance(10, 10),
    2,
    (value) => {
      read.push(value)
      if (typeof value !== 'string') return undefined
      return { signal: value, chars: value.length }
    },
    (reason) => refused.push(reason)
  )
  assert.equal(check(0, undefined, 'b', 'a'), undefined)
  assert.equal(check(0, 'a', undefined, 'a'), undefined)
  assert.equal(check(0, 'a', 'b', false), undefined)
  assert.deepEqual(check(0, 'a', 'b', 'abc'), {
    from: 'a',
    to: 'b',
    signal: 'abc'
  })
  assert.equal(check(0, 'a', 'b', 'unread'), undefined)
  assert.equal(check(2, 'a', 'b', 'too large'), undefined)
  assert.deepEqual(check(5, 'a', 'b', 'x'), { from: 'a', to: 'b', signal: 'x' })
  assert.deepEqual(read, [false, 'abc', 'too large', 'x'])
  assert.deepEqual(refused, [
    'signal needs a sender and a receiver',
    'signal needs a sender and a receiver',
    'signal refused: not a call setup message',
    'signal refused: sending too fast',
    'signal refused: sending too fast'
  ])
})
