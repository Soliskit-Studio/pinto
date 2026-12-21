// The room page's error reports: what the server logs, what it refuses
// without a log line, and the cap for the whole server.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startServer, type Server } from './helpers.ts'

let server: Server
before(async () => {
  server = await startServer({ PINTO_TEST_TIMINGS: '' }, { manualClock: true })
})
after(async () => {
  await server.stop()
})

const report = {
  kind: 'Camera and microphone',
  type: 'NotAllowedError',
  browser: 'Safari 26',
  system: 'iOS',
  device: 'phone',
  camera: true,
  microphone: false,
  joined: true
}

// A request the server never answers fails here instead of hanging the test
const signal = () => AbortSignal.timeout(5_000)

function send(body: unknown, type = 'application/json') {
  return fetch(`${server.url}/report`, {
    method: 'POST',
    headers: { 'Content-Type': type },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    signal: signal()
  })
}

/** Sends the body and returns its status and the log lines it added */
async function logged(body: unknown, type?: string) {
  const from = server.output().length
  const response = await send(body, type)
  // A request after it shows that anything this one logged has arrived
  await fetch(`${server.url}/config`, { signal: signal() })
  return {
    status: response.status,
    lines: server
      .output()
      .slice(from)
      .split('\n')
      .filter((line) => line.startsWith('error report:'))
  }
}

void test('a report is logged as one line with its fields in order', async () => {
  // Fields arrive in another order and come out in the fixed one
  const { kind, ...rest } = report
  assert.deepEqual(await logged({ ...rest, kind }), {
    status: 204,
    lines: [
      'error report: {"kind":"Camera and microphone","type":"NotAllowedError","browser":"Safari 26","system":"iOS","device":"phone","camera":true,"microphone":false,"joined":true}'
    ]
  })
})

void test('a page error report needs no type or flags', async () => {
  assert.deepEqual(
    await logged({
      kind: 'Page error',
      browser: 'Other',
      system: 'Other',
      device: 'computer'
    }),
    {
      status: 204,
      lines: [
        'error report: {"kind":"Page error","browser":"Other","system":"Other","device":"computer"}'
      ]
    }
  )
})

void test('each kind, type, browser, system and device on the lists is taken', async () => {
  const takes = [
    ...[
      'Call connection',
      'Connection problem',
      'Cannot join',
      'Photo',
      'Room in use',
      'Browser not supported'
    ].map((kind) => ({ kind })),
    ...[
      'negotiation-failed',
      'AbortError',
      'NotFoundError',
      'NotReadableError',
      'OverconstrainedError',
      'SecurityError',
      'other'
    ].map((type) => ({ type })),
    ...['Chrome 147', 'Edge 1', 'Firefox 999'].map((browser) => ({ browser })),
    ...['iPadOS', 'Android', 'ChromeOS', 'macOS', 'Windows', 'Linux'].map(
      (system) => ({ system })
    ),
    ...['tablet', 'computer'].map((device) => ({ device }))
  ]
  for (const change of takes) {
    const { status, lines } = await logged({ ...report, ...change })
    assert.equal(status, 204, JSON.stringify(change))
    assert.equal(lines.length, 1, JSON.stringify(change))
  }
})

void test('a report with any unknown field or value is refused without a log line', async () => {
  const refusals: unknown[] = [
    { ...report, room: 'team' },
    { ...report, kind: 'Call failure' },
    { ...report, kind: 1 },
    { ...report, type: 'NotAllowed' },
    { ...report, type: null },
    { ...report, browser: 'Safari' },
    { ...report, browser: 'Safari 0' },
    { ...report, browser: 'Safari 1000' },
    { ...report, browser: 'Opera 99' },
    { ...report, browser: 'Other 2' },
    { ...report, browser: ' Safari 26' },
    { ...report, browser: 26 },
    { ...report, browser: ['Safari 26'] },
    { ...report, system: 'iPhone' },
    { ...report, device: 'watch' },
    { ...report, camera: 'yes' },
    { ...report, joined: 1 },
    { kind: report.kind, browser: report.browser, system: report.system },
    { kind: report.kind, browser: report.browser, device: report.device },
    { kind: report.kind, system: report.system, device: report.device },
    [report],
    'null',
    '"report"',
    '{"kind":',
    // Valid JSON, but past the 2 KB limit
    JSON.stringify(report) + ' '.repeat(2048)
  ]
  for (const body of refusals) {
    assert.deepEqual(
      await logged(body),
      { status: 400, lines: [] },
      JSON.stringify(body)
    )
  }
  assert.deepEqual(await logged(JSON.stringify(report), 'text/plain'), {
    status: 400,
    lines: []
  })
})

void test('past 60 reports an hour, reports are refused until the hour has passed', async () => {
  // The hour starts with this test's first report; earlier tests sent
  // theirs at the same clock reading, so it moves past them first
  await server.advanceClock(3_600_000)
  for (let sent = 0; sent < 60; sent++) {
    assert.equal((await send(report)).status, 204)
  }
  assert.deepEqual(await logged(report), { status: 429, lines: [] })
  // A refused report is refused for itself, whatever the cap
  assert.equal((await send({ ...report, room: 'team' })).status, 400)
  await server.advanceClock(3_599_999)
  assert.deepEqual(await logged(report), { status: 429, lines: [] })
  await server.advanceClock(1)
  assert.equal((await logged(report)).lines.length, 1)
})
