import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { test } from 'node:test'
import express from 'express'
import worker from '../diagnostics-worker/index.ts'
import { readDiagnostic } from '../src/diagnostic-report.ts'
import { diagnosticRoutes, diagnosticSink } from '../src/diagnostics.ts'
import { launchBrowser, startServer } from './helpers.ts'

const secret = 's'.repeat(43)
const sinkUrl = 'https://fake.example.workers.dev/reports'
const report = {
  code: 'call-connection',
  browser: 'safari',
  device: 'phone',
  cameraOn: false,
  muted: true,
  joined: true
} as const

void test('rejects everything outside the fixed report schema', () => {
  assert.deepEqual(readDiagnostic(report), report)
  assert.deepEqual(
    readDiagnostic({
      code: 'page-error',
      browser: 'other',
      device: 'computer'
    }),
    { code: 'page-error', browser: 'other', device: 'computer' }
  )
  for (const bad of [
    null,
    ['page-error'],
    '',
    {},
    { ...report, code: 'free-text' },
    { ...report, browser: 'raw-browser' },
    { ...report, device: 'raw-device' },
    { ...report, cameraOn: 1 },
    { ...report, message: 'fake private text' },
    { ...report, room: 'fake-room' },
    { ...report, browserVersion: 99 },
    { ...report, ip: '192.0.2.2' }
  ])
    assert.equal(readDiagnostic(bad), undefined)
})

void test('the actual room has no diagnostics notice and the stock server sends nothing without the approved sink', async () => {
  const server = await startServer({
    PINTO_DIAGNOSTIC_ENDPOINT: '',
    PINTO_DIAGNOSTIC_SECRET: ''
  })
  try {
    const room = await fetch(server.url + '/room/garden')
    assert.equal(room.status, 200)
    assert.doesNotMatch(await room.text(), /diagnostics-notice/)
    const response = await fetch(server.url + '/diagnostics')
    assert.equal(response.status, 404)
    assert.doesNotMatch(server.output(), /call-connection|fake private text/)
  } finally {
    await server.stop()
  }
})

void test('the configured stock app exposes only a no-content readiness check before an error', async () => {
  const server = await startServer({
    PINTO_DIAGNOSTIC_ENDPOINT: sinkUrl,
    PINTO_DIAGNOSTIC_SECRET: secret
  })
  try {
    const response = await fetch(server.url + '/diagnostics')
    assert.equal(response.status, 204)
    assert.equal(await response.text(), '')
    assert.doesNotMatch(server.output(), /fake\.example|call-connection/)
  } finally {
    await server.stop()
  }
})

void test('the browser uses a no-payload enablement check, then sends one stripped report only while enabled', async () => {
  const js = (
    await readFile(
      new URL('../public/room-diagnostics.js', import.meta.url),
      'utf8'
    )
  ).replace('export async function', 'async function')
  const syntheticUA =
    'Version/26.1 Mobile Safari/604.1 iPhone (FAKE-IDENTIFIER)'
  for (const active of [true, false]) {
    const sent: { url: string; init: RequestInit }[] = []
    const fakeFetch = (url: string, init: RequestInit) => {
      sent.push({ url, init })
      return Promise.resolve(new Response(null, { status: active ? 204 : 404 }))
    }
    const result: unknown = vm.runInNewContext(
      `${js}\n(async () => { await reportDiagnostic('page-error'); await reportDiagnostic('page-error'); })()`,
      {
        fetch: fakeFetch,
        navigator: { userAgent: syntheticUA, maxTouchPoints: 1 }
      }
    )
    assert.ok(result instanceof Object || typeof result === 'object')
    await Promise.resolve(result)
    assert.equal(sent.length, active ? 2 : 1)
    const first = sent[0]
    assert.equal(first.url, '/diagnostics')
    assert.equal(first.init.body, undefined)
    assert.equal(first.init.credentials, 'omit')
    assert.equal(first.init.referrerPolicy, 'no-referrer')
    if (active) {
      const second = sent[1]
      assert.equal(second.url, '/diagnostics')
      assert.equal(second.init.method, 'POST')
      assert.equal(second.init.credentials, 'omit')
      assert.equal(second.init.referrerPolicy, 'no-referrer')
      assert.equal(
        second.init.body,
        JSON.stringify({
          code: 'page-error',
          browser: 'safari',
          device: 'phone'
        })
      )
    }
  }
})

void test('Render validates and forwards once without a body on errors or quota exhaustion', async () => {
  const sent: { url: string; init: RequestInit }[] = []
  const fakeFetch: typeof fetch = (resource, init) => {
    assert.ok(resource instanceof URL && init)
    sent.push({ url: resource.href, init })
    return Promise.reject(new Error('synthetic quota'))
  }
  for (const [target, key] of [
    [undefined, secret],
    [sinkUrl, undefined],
    [sinkUrl, 'short'],
    ['garbage', secret],
    ['http://fake.example.workers.dev/reports', secret],
    ['https://not.example/reports', secret],
    ['https://fake.example.workers.dev/other', secret],
    ['https://name@fake.example.workers.dev/reports', secret],
    ['https://:pass@fake.example.workers.dev/reports', secret],
    ['https://fake.example.workers.dev:444/reports', secret],
    ['https://fake.example.workers.dev/reports?s=1', secret],
    ['https://fake.example.workers.dev/reports#x', secret]
  ]) {
    assert.equal(diagnosticSink(target, key, fakeFetch), undefined)
  }
  const successful = diagnosticSink(sinkUrl, secret, () =>
    Promise.resolve(new Response(null, { status: 204 }))
  )
  assert.ok(successful)
  await successful(report)
  const sink = diagnosticSink(sinkUrl, secret, fakeFetch)
  assert.ok(sink)
  const app = express()
  app.use('/diagnostics', diagnosticRoutes(sink))
  const local = app.listen(0, '127.0.0.1')
  try {
    await new Promise<void>((resolve) => local.once('listening', resolve))
    const where = local.address()
    assert.ok(where && typeof where !== 'string')
    const url = `http://127.0.0.1:${String(where.port)}/diagnostics`
    const readiness = await fetch(url)
    assert.equal(readiness.status, 204)
    assert.equal(readiness.headers.get('cache-control'), 'no-store')
    const post = (body: string) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body
      })
    assert.equal((await post('{')).status, 400)
    assert.equal(
      (await post(JSON.stringify({ ...report, ip: '192.0.2.2' }))).status,
      400
    )
    assert.equal(
      (await post(JSON.stringify({ ...report, message: 'a'.repeat(600) })))
        .status,
      400
    )
    assert.equal(sent.length, 0)
    const accepted = await post(JSON.stringify(report))
    assert.equal(accepted.status, 204)
    assert.equal(await accepted.text(), '')
    assert.equal(sent.length, 1)
    assert.equal(sent[0].url, sinkUrl)
    assert.equal(sent[0].init.redirect, 'error')
    assert.equal(
      new Headers(sent[0].init.headers).get('authorization'),
      `Bearer ${secret}`
    )
    assert.equal(sent[0].init.body, JSON.stringify(report))
    for (let i = 0; i < 60; i++) await post(JSON.stringify(report))
    assert.equal(sent.length, 60)
  } finally {
    local.close()
  }
})

void test('the Worker has only an authenticated bounded append, with no read or log fallback', async () => {
  const writes: (string | number | null)[][] = []
  let drop = false
  const env = {
    REPORT_SECRET: secret,
    REPORTS: {
      prepare(sql: string) {
        assert.match(sql, /^INSERT INTO reports /)
        return {
          bind(...fields: (string | number | null)[]) {
            return {
              run: () => {
                if (drop)
                  return Promise.reject(new Error('synthetic Free quota limit'))
                writes.push(fields)
                return Promise.resolve()
              }
            }
          }
        }
      }
    }
  }
  const post = (value: string, key = secret) =>
    new Request(sinkUrl, {
      method: 'POST',
      body: value,
      headers: {
        authorization: `Bearer ${key}`,
        'content-length': String(Buffer.byteLength(value))
      }
    })
  assert.equal((await worker.fetch(new Request(sinkUrl), env)).status, 404)
  assert.equal(
    (await worker.fetch(post(JSON.stringify(report), 'x'.repeat(43)), env))
      .status,
    401
  )
  assert.equal(
    (await worker.fetch(post(JSON.stringify(report), 'short'), env)).status,
    401
  )
  assert.equal((await worker.fetch(post('x'.repeat(513)), env)).status, 400)
  assert.equal((await worker.fetch(post(''), env)).status, 400)
  assert.equal((await worker.fetch(post('{'), env)).status, 503)
  assert.equal(
    (
      await worker.fetch(post(JSON.stringify(report)), {
        ...env,
        REPORT_SECRET: ''
      })
    ).status,
    401
  )
  assert.equal(
    (
      await worker.fetch(
        post(JSON.stringify({ ...report, message: 'fake sensitive text' })),
        env
      )
    ).status,
    400
  )
  assert.equal(writes.length, 0)
  assert.equal(
    (await worker.fetch(post(JSON.stringify(report)), env)).status,
    204
  )
  assert.deepEqual(writes, [['call-connection', 'safari', 'phone', 0, 1, 1]])
  const early = { code: 'page-error', browser: 'other', device: 'computer' }
  assert.equal(
    (await worker.fetch(post(JSON.stringify(early)), env)).status,
    204
  )
  assert.deepEqual(writes[1], [
    'page-error',
    'other',
    'computer',
    null,
    null,
    null
  ])
  drop = true
  const failed = await worker.fetch(post(JSON.stringify(report)), env)
  assert.equal(failed.status, 503)
  assert.equal(await failed.text(), '')
  assert.equal(writes.length, 2)
})

void test('a visible synthetic page error sends only the fixed code and does not block Join', async () => {
  const server = await startServer({
    PINTO_DIAGNOSTIC_ENDPOINT: '',
    PINTO_DIAGNOSTIC_SECRET: ''
  })
  try {
    const browser = await launchBrowser()
    try {
      const page = await browser.newPage({
        viewport: { width: 390, height: 844 }
      })
      const requests: string[] = []
      await page.route('**/diagnostics', async (route) => {
        requests.push(route.request().method())
        await route.fulfill({ status: 204 })
      })
      await page.goto(server.url + '/room/synthetic')
      await page.waitForFunction(
        () => !document.querySelector<HTMLButtonElement>('#call')?.disabled
      )
      assert.equal(await page.locator('.diagnostics-notice').count(), 0)
      assert.deepEqual(requests, [])
      const posted = page.waitForRequest(
        (request) =>
          request.url().endsWith('/diagnostics') && request.method() === 'POST'
      )
      for (let i = 0; i < 2; i++) {
        await page.evaluate(() =>
          window.dispatchEvent(
            new ErrorEvent('error', { message: 'FAKE-DETAIL-DO-NOT-SEND' })
          )
        )
      }
      const request = await posted
      const body = request.postData()
      assert.ok(body)
      const saved = readDiagnostic(JSON.parse(body) as unknown)
      assert.ok(saved)
      assert.equal(saved.code, 'page-error')
      assert.deepEqual(Object.keys(saved).sort(), ['browser', 'code', 'device'])
      assert.equal(request.headers()['cookie'], undefined)
      assert.equal(request.headers()['referer'], undefined)
      assert.match(
        await page.locator('#error').innerText(),
        /FAKE-DETAIL-DO-NOT-SEND/
      )
      assert.doesNotMatch(body, /FAKE-DETAIL-DO-NOT-SEND/)
      assert.deepEqual(requests, ['GET', 'POST'])
      assert.equal(await page.locator('#call').isDisabled(), false)
    } finally {
      await browser.close()
    }
  } finally {
    await server.stop()
  }
})

void test('displayed room errors send their fixed codes and only the current call flags', async () => {
  const server = await startServer({
    PINTO_DIAGNOSTIC_ENDPOINT: '',
    PINTO_DIAGNOSTIC_SECRET: ''
  })
  try {
    const browser = await launchBrowser()
    try {
      const page = await browser.newPage()
      const methods: string[] = []
      page.on('request', (request) => {
        if (new URL(request.url()).pathname === '/diagnostics')
          methods.push(request.method())
      })
      await page.route('**/diagnostics', (route) =>
        route.fulfill({ status: 204 })
      )
      await page.goto(server.url + '/room/synthetic-errors')
      await page.waitForFunction(
        () => !document.querySelector<HTMLButtonElement>('#call')?.disabled
      )
      const cases = [
        ['Browser not supported', 'unsupported-browser'],
        ['Call connection', 'call-connection'],
        ['Connection problem', 'connection-problem'],
        ['Camera and microphone', 'media'],
        ['Photo', 'photo'],
        ['Cannot join', 'cannot-join'],
        ['Room in use', 'room-in-use']
      ] as const
      let i = 0
      for (const [heading, code] of cases) {
        const flags = {
          cameraOn: (i & 1) !== 0,
          muted: (i & 2) !== 0,
          joined: (i & 4) !== 0
        }
        const posted = page.waitForRequest(
          (request) =>
            new URL(request.url()).pathname === '/diagnostics' &&
            request.method() === 'POST',
          { timeout: 5_000 }
        )
        await page.evaluate(
          async ({ heading, flags, first }) => {
            const { showError } = (await import(
              new URL('/room-errors.js', location.origin).href
            )) as typeof import('../public/room-errors.js')
            const { state } = (await import(
              new URL('/room-state.js', location.origin).href
            )) as typeof import('../public/room-state.js')
            Object.assign(state, flags)
            if (first) showError('Unlisted local error', 'Unlisted detail')
            showError(heading, 'Private synthetic detail')
            showError(heading, 'Second private synthetic detail')
          },
          { heading, flags, first: i === 0 }
        )
        const body = (await posted).postData()
        assert.ok(body)
        assert.deepEqual(readDiagnostic(JSON.parse(body) as unknown), {
          code,
          browser: 'chrome',
          device: 'computer',
          ...flags
        })
        assert.doesNotMatch(body, /detail/i)
        i += 1
      }
      assert.deepEqual(methods, ['GET', ...cases.map(() => 'POST')])
    } finally {
      await browser.close()
    }
  } finally {
    await server.stop()
  }
})
