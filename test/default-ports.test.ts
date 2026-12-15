import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runIsolated } from './default-port-namespace.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

/**
 * Runs a default-port helper at full fidelity on the real ports 80 and 443,
 * in a private network namespace of its own (default-port-namespace.mjs):
 * nothing outside the run can hold those ports, and nothing the run starts
 * keeps them. The helpers' own assertions are unchanged: the same server,
 * the same browser, the same dialed-URL and status checks.
 *
 * A helper that fails before printing any marker line never reached its own
 * assertions: its server or browser did not start. That is a runner hiccup,
 * so it gets two more attempts, each in a fresh namespace, and every
 * attempt's status and output is logged so a persistent cause is visible. A
 * helper that printed a marker, pass or fail, is never retried.
 */
async function run(
  script: string
): Promise<{ status: number | null; output: string }> {
  const once = () =>
    runIsolated([process.execPath, script], { cwd: root, timeoutMs: 90_000 })
  let result = await once()
  for (
    let attempt = 1;
    attempt < 3 && result.status !== 0 && !/FALLBACK-/.test(result.output);
    attempt++
  ) {
    console.error(
      `Default-port helper ${script} did not start (status ${String(result.status)}), retrying`,
      result.output.slice(0, 2000)
    )
    result = await once()
  }
  if (result.swept > 0)
    console.error(
      `Default-port helper ${script} left ${String(result.swept)} process(es) in its namespace; they were killed`
    )
  return result
}

void test(
  'the server listens on port 443 when PORT is not configured',
  { timeout: 90_000 },
  async () => {
    const { status, output } = await run('test/default-port-server.helper.mjs')
    assert.match(output, /FALLBACK-443-HTTP 200/, output)
    assert.equal(status, 0, output)
  }
)

void test(
  'the room page connects on the default port when the URL has none',
  { timeout: 90_000 },
  async () => {
    const { status, output } = await run('test/default-port-client.helper.mjs')
    assert.match(
      output,
      /FALLBACK-80-WS ws:\/\/127\.0\.0\.1\/socket\.io\//,
      output
    )
    assert.equal(status, 0, output)
  }
)

void test(
  'the room page connects with wss on the default port over HTTPS',
  { timeout: 90_000 },
  async () => {
    const { status, output } = await run(
      'test/default-port-https-client.helper.mjs'
    )
    assert.match(
      output,
      /FALLBACK-443-WSS wss:\/\/127\.0\.0\.1\/socket\.io\//,
      output
    )
    assert.equal(status, 0, output)
  }
)
