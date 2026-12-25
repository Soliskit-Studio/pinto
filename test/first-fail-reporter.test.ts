import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'

const wrapper = fileURLToPath(
  new URL('../.github/scripts/run-tests-first-fail.mjs', import.meta.url)
)

function run(t: TestContext, body: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pinto-first-fail-'))
  t.after(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const file = join(dir, 'sample.test.mjs')
  writeFileSync(
    file,
    `import assert from 'node:assert/strict'\nimport { test } from 'node:test'\n${body}\n`
  )
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FIRST_FAIL_RUN_ID: 'reporter-test',
    FIRST_FAIL_LEDGER_DIR: join(dir, 'ledger')
  }
  delete env.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, [wrapper, '--', file], {
    encoding: 'utf8',
    env
  })
}

void test('the first failing test prints its error before the run stops', (t) => {
  const result = run(
    t,
    "test('sample failure', () => { assert.equal('seen', 'wanted', 'sample message') })"
  )
  assert.equal(result.status, 1)
  assert.match(result.stderr, /first failing test: sample failure/)
  assert.match(result.stderr, /sample message/)
  assert.match(result.stderr, /actual: 'seen'/)
  assert.match(result.stderr, /expected: 'wanted'/)
  assert.match(result.stderr, /sample\.test\.mjs:3/)
})

void test('an infrastructure failure still blocks the run and prints its error', (t) => {
  const result = run(
    t,
    "test('sample block', () => { throw new Error('PINTO-INFRA: sample namespace') })"
  )
  assert.equal(result.status, 2)
  assert.match(result.stderr, /PINTO-INFRA: sample namespace/)
})
