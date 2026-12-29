import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { test } from 'node:test'
import express from 'express'
import worker from '../diagnostics-worker/index.ts'
import { readDiagnostic } from '../src/diagnostic-report.ts'
import { diagnosticAssets } from '../src/diagnostic-assets.ts'
import { diagnosticRoutes, diagnosticSink } from '../src/diagnostics.ts'
import { eventually, launchBrowser, startServer } from './helpers.ts'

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
    PINTO_DIAGNOSTIC_SECRET: secret,
    RENDER_GIT_COMMIT: release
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
      `${js}\n(async () => { await reportDiagnostic('page-error'); await reportDiagnostic('call-connection'); await reportDiagnostic('call-connection'); })()`,
      {
        fetch: fakeFetch,
        navigator: { userAgent: syntheticUA, maxTouchPoints: 1 },
        // A new context has no process.env, so a mutation run names its
        // active mutant here, as launchBrowser does for pages.
        __stryker__: { activeMutant: process.env.__STRYKER_ACTIVE_MUTANT__ }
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
          code: 'call-connection',
          browser: 'safari',
          device: 'phone'
        })
      )
    }
  }
})

void test('a report names the browser and device from the user agent', async () => {
  const js = (
    await readFile(
      new URL('../public/room-diagnostics.js', import.meta.url),
      'utf8'
    )
  ).replace('export async function', 'async function')
  const cases: [string, number, string, string][] = [
    ['Windows Chrome/1 Safari/1 Edg/1', 10, 'edge', 'computer'],
    ['Android Chrome/1 Mobile Safari/1 EdgA/1', 5, 'edge', 'phone'],
    ['iPhone EdgiOS/1 Mobile Safari/1', 5, 'edge', 'phone'],
    ['Windows Firefox/1', 0, 'firefox', 'computer'],
    ['iPad FxiOS/1 Mobile Safari/1', 5, 'firefox', 'tablet'],
    ['Android Chrome/1 Safari/1', 5, 'chrome', 'tablet'],
    ['iPhone CriOS/1 Mobile Safari/1', 5, 'chrome', 'phone'],
    ['Macintosh Safari/1', 1, 'safari', 'computer'],
    ['Macintosh Safari/1', 5, 'safari', 'tablet'],
    ['Something else', 0, 'other', 'computer']
  ]
  for (const [userAgent, maxTouchPoints, browser, device] of cases) {
    const sent: RequestInit[] = []
    const result: unknown = vm.runInNewContext(
      `${js}\nreportDiagnostic('photo')`,
      {
        fetch: (_url: string, init: RequestInit) => {
          sent.push(init)
          return Promise.resolve(new Response(null, { status: 204 }))
        },
        navigator: { userAgent, maxTouchPoints },
        __stryker__: { activeMutant: process.env.__STRYKER_ACTIVE_MUTANT__ }
      }
    )
    await Promise.resolve(result)
    assert.deepEqual(
      sent.map(({ body, keepalive }) => ({ body, keepalive })),
      [
        { body: undefined, keepalive: undefined },
        {
          body: JSON.stringify({ code: 'photo', browser, device }),
          keepalive: true
        }
      ],
      userAgent
    )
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
  assert.deepEqual(writes, [
    ['call-connection', 'safari', 'phone', 0, 1, 1, null, null]
  ])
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

void test('a page error without a first-party source still appears and does not block Join', async () => {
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
      await page.evaluate(() =>
        window.dispatchEvent(
          new ErrorEvent('error', { message: 'FAKE-DETAIL-DO-NOT-SEND' })
        )
      )
      assert.match(
        await page.locator('#error').innerText(),
        /FAKE-DETAIL-DO-NOT-SEND/
      )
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

const release = 'abcdef0123456789abcdef0123456789abcdef01'
const testCrash = {
  kind: 'exception',
  release,
  errorClass: 'TypeError',
  frames: [{ asset: 'room-config.js', line: 5, column: 9 }]
} as const
const earlyReport = { code: 'page-error', browser: 'other', device: 'computer' }

void test('crash validation admits every first-party script and error class', () => {
  const scripts =
    'diagnostic-contract element ordinal page-error room-admission room-call room-calls room-config room-crash room-diagnostics room-elements room-errors room-media room-pairing room-render room-state room'
  for (const script of scripts.split(' ')) {
    const crash = { kind: 'asset', release, asset: `${script}.js` }
    assert.deepEqual(
      readDiagnostic({ ...earlyReport, crash }),
      { ...earlyReport, crash },
      crash.asset
    )
  }
  const classes =
    'Error TypeError ReferenceError RangeError SyntaxError URIError AggregateError AbortError InvalidStateError NotAllowedError NotFoundError NotReadableError NotSupportedError OperationError other'
  for (const errorClass of classes.split(' ')) {
    const crash = { ...testCrash, errorClass }
    assert.deepEqual(
      readDiagnostic({ ...earlyReport, crash }),
      { ...earlyReport, crash },
      errorClass
    )
  }
})

void test('crash validation only admits exact known release and bounded source fields', () => {
  const frame = testCrash.frames[0]
  const asset = { kind: 'asset', release, asset: 'room-config.js' }
  assert.deepEqual(readDiagnostic({ ...earlyReport, crash: testCrash }), {
    ...earlyReport,
    crash: testCrash
  })
  assert.deepEqual(readDiagnostic({ ...earlyReport, crash: asset }), {
    ...earlyReport,
    crash: asset
  })
  for (const crash of [
    null,
    [],
    'raw-stack',
    {},
    { ...testCrash, release: 'short' },
    { ...testCrash, release: 8 },
    { ...testCrash, kind: 'local error' },
    { ...testCrash, stack: 'private stack' },
    { ...testCrash, errorClass: 'Custom error: private' },
    { ...testCrash, errorClass: null },
    { ...testCrash, frames: 'private' },
    { ...testCrash, frames: [] },
    { ...testCrash, frames: [frame, frame, frame, frame] },
    { ...testCrash, frames: [null] },
    { ...testCrash, frames: [{ ...frame, note: 'secret' }] },
    {
      ...testCrash,
      frames: [{ ...frame, asset: 'https://example.invalid/room-config.js' }]
    },
    { ...testCrash, frames: [{ ...frame, asset: 1 }] },
    { ...testCrash, frames: [{ ...frame, line: '1' }] },
    { ...testCrash, frames: [{ ...frame, line: 1.1 }] },
    { ...testCrash, frames: [{ ...frame, line: 0 }] },
    { ...testCrash, frames: [{ ...frame, column: 1_000_001 }] },
    { ...testCrash, frames: [{ ...frame, column: 0 }] },
    { ...asset, frames: [] },
    { ...asset, asset: 'private-asset.js' },
    { ...asset, asset: 1 }
  ])
    assert.equal(readDiagnostic({ ...earlyReport, crash }), undefined)
  assert.equal(readDiagnostic({ ...report, crash: testCrash }), undefined)
})

void test('the dormant stock room keeps its scripts; an enabled stock room serves its exact release only', async () => {
  const pinpoint = `/pinto-release/${release}`
  const enabled = {
    PINTO_DIAGNOSTIC_ENDPOINT: sinkUrl,
    PINTO_DIAGNOSTIC_SECRET: secret
  }
  for (const [settings, tagged] of [
    [
      {
        PINTO_DIAGNOSTIC_ENDPOINT: '',
        PINTO_DIAGNOSTIC_SECRET: '',
        RENDER_GIT_COMMIT: release
      },
      false
    ],
    [{ ...enabled, RENDER_GIT_COMMIT: '' }, false],
    [{ ...enabled, RENDER_GIT_COMMIT: 'not-a-commit' }, false],
    [{ ...enabled, RENDER_GIT_COMMIT: release }, true]
  ] as const) {
    const server = await startServer(settings)
    try {
      const page = await fetch(server.url + '/room/synthetic')
      const html = await page.text()
      const tag = tagged ? pinpoint : ''
      assert.ok(html.includes(`src="${tag}/page-error.js"`))
      assert.ok(html.includes(`src="${tag}/room.js"`))
      const versioned = await fetch(server.url + pinpoint + '/room.js')
      assert.equal(versioned.status, tagged ? 200 : 404)
      assert.equal(
        (await fetch(server.url + '/diagnostics')).status,
        tagged ? 204 : 404
      )
      if (tagged) {
        assert.equal(page.headers.get('cache-control'), 'no-store')
        const bytes = await readFile(
          new URL('../public/room.js', import.meta.url),
          'utf8'
        )
        assert.equal(await versioned.text(), bytes)
        assert.equal(
          (
            await fetch(
              server.url + '/pinto-release/' + '0'.repeat(40) + '/room.js'
            )
          ).status,
          404
        )
        assert.equal(
          (await fetch(server.url + pinpoint + '/room.html')).status,
          404
        )
        const old = await fetch(server.url + '/diagnostics', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            ...earlyReport,
            crash: { ...testCrash, release: '0'.repeat(40) }
          })
        })
        assert.equal(old.status, 400)
      }
    } finally {
      await server.stop()
    }
  }
})

void test('a stored crash identifies the exact synthetic release and source without private strings', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(
    await readFile(
      new URL('../diagnostics-worker/schema.sql', import.meta.url),
      'utf8'
    )
  )
  const oldDb = new DatabaseSync(':memory:')
  oldDb.exec(
    'CREATE TABLE reports (code TEXT, browser TEXT, device TEXT, camera INTEGER, muted INTEGER, joined INTEGER)'
  )
  oldDb.exec("INSERT INTO reports (code) VALUES ('page-error')")
  oldDb.exec(
    await readFile(
      new URL('../diagnostics-worker/add-crash-columns.sql', import.meta.url),
      'utf8'
    )
  )
  assert.deepEqual(
    { ...oldDb.prepare('SELECT code, crash, crash_group FROM reports').get() },
    { code: 'page-error', crash: null, crash_group: null }
  )
  oldDb.close()
  const toWorker: typeof fetch = async (address, init) => {
    assert.ok(init && typeof init.body === 'string')
    const headers = new Headers(init.headers)
    headers.set('content-length', String(Buffer.byteLength(init.body)))
    return worker.fetch(new Request(address, { ...init, headers }), {
      REPORT_SECRET: secret,
      REPORTS: {
        prepare(sql) {
          return {
            bind(...values) {
              return {
                run() {
                  db.prepare(sql).run(...values)
                  return Promise.resolve()
                }
              }
            }
          }
        }
      }
    })
  }
  const app = express()
  const publicDir = fileURLToPath(new URL('../public/', import.meta.url))
  const base = `/pinto-release/${release}`
  const privateValues = [
    'fake-room-name',
    '192.0.2.4',
    'caller@example.invalid',
    'private-argument',
    'fake-private-path'
  ]
  const forbidden = new RegExp(
    privateValues.map((x) => x.replaceAll('.', '\\.')).join('|')
  )
  const payload = privateValues.join(' ')
  const seeded = [
    {
      kind: 'exception',
      asset: 'room-config.js',
      line: 3,
      class: 'TypeError',
      source: `function seeded() {\n  const privateMessage = ${JSON.stringify(payload)}\n  throw new TypeError(privateMessage)\n}\nseeded()`
    },
    {
      kind: 'rejection',
      asset: 'room-state.js',
      line: 4,
      class: 'ReferenceError',
      source: `function parentFrame() {\n  return childFrame()\n}\nfunction childFrame() { throw new ReferenceError(${JSON.stringify(payload)}) }\nPromise.resolve().then(parentFrame)`
    },
    {
      kind: 'asset',
      asset: 'room-media.js',
      line: null,
      class: null,
      source: null
    }
  ] as const
  for (const crash of seeded) {
    app.get(base + '/' + crash.asset, (_request, response) => {
      if (crash.source === null) response.status(404).end()
      else response.type('text/javascript').send(crash.source)
    })
  }
  diagnosticAssets(app, publicDir, release)
  app.use(express.static(publicDir))
  const sink = diagnosticSink(sinkUrl, secret, toWorker)
  assert.ok(sink)
  app.use('/diagnostics', diagnosticRoutes(sink, release))
  app.get('/room/:id', (request, response) =>
    response
      .type('html')
      .send(
        `<div id="error" hidden></div><script src="${request.query.versioned === 'yes' ? base : ''}/page-error.js"></script>`
      )
  )
  const server = app.listen(0, '127.0.0.1')
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const local = `http://127.0.0.1:${String(address.port)}`
    const browser = await launchBrowser()
    try {
      const scrubPage = await browser.newPage()
      try {
        await scrubPage.goto(local + '/room/scrub')
        const scrubbed = await scrubPage.evaluate(
          async ({ release, base }) => {
            const { describeCrash } = (await import(
              location.origin + '/room-crash.js'
            )) as typeof import('../public/room-crash.js')
            const known = location.origin + base + '/room-config.js'
            const wrong =
              location.origin +
              base.replace(release, 'd'.repeat(40)) +
              '/room-state.js'
            const rejected = [
              'not a url',
              'https://other.invalid' + base + '/room-config.js',
              known + '?private-argument',
              known + '#fake-private-path',
              known + '/extra',
              location.origin + '/room-config.js',
              location.origin + base + '/secret.js',
              location.origin +
                base.replace(release, 'wrong') +
                '/room-config.js',
              'http://alias:private-argument@' +
                location.host +
                base +
                '/room-config.js'
            ].map((source) => describeCrash('asset', undefined, source, 0, 0))
            const reason = new Error('private-argument')
            reason.name = 'private-argument'
            reason.stack = [
              'Error: private-argument',
              '    at https://other.invalid/room-config.js:55:1',
              `    at callback (${known}:5:9)`,
              `another@${wrong}:4:1`,
              `next@${known}:6:2`,
              `invalid@${known}:0:1`,
              `last@${known}:7:3`,
              `ignored@${known}:8:4`
            ].join('\n')
            const normalized = describeCrash('rejection', reason, '', 0, 0)
            const withoutLine = describeCrash(
              'exception',
              undefined,
              known,
              0,
              1
            )
            delete reason.stack
            const noStack = describeCrash('rejection', reason, '', 0, 0)
            return { rejected, normalized, withoutLine, noStack }
          },
          { release, base }
        )
        assert.ok(scrubbed.rejected.every((entry) => entry === undefined))
        assert.equal(scrubbed.withoutLine, undefined)
        assert.equal(scrubbed.noStack, undefined)
        assert.deepEqual(scrubbed.normalized, {
          kind: 'rejection',
          release,
          errorClass: 'other',
          frames: [
            { asset: 'room-config.js', line: 5, column: 9 },
            { asset: 'room-config.js', line: 6, column: 2 },
            { asset: 'room-config.js', line: 7, column: 3 }
          ]
        })
      } finally {
        await scrubPage.close()
      }

      for (const [index, seed] of [...seeded, ...seeded].entries()) {
        const page = await browser.newPage()
        try {
          const mode = index < seeded.length ? 'yes' : 'no'
          await page.goto(local + '/room/fake-room-name?versioned=' + mode)
          // A visible but unlocated error must not take this page's one
          // report. Drain its already-fired handler before the seeded fault.
          const requests: string[] = []
          page.on('request', (request) => {
            if (new URL(request.url()).pathname === '/diagnostics')
              requests.push(request.method())
          })
          await page.evaluate(
            async (scriptBase) => {
              window.dispatchEvent(
                new ErrorEvent('error', { message: 'private-argument' })
              )
              await Promise.all([
                import(location.origin + scriptBase + '/room-diagnostics.js'),
                import(location.origin + scriptBase + '/room-crash.js')
              ])
            },
            mode === 'yes' ? base : ''
          )
          assert.match(
            await page.locator('#error').innerText(),
            /private-argument/
          )
          assert.deepEqual(requests, [])
          const post = page.waitForRequest(
            (r) =>
              r.method() === 'POST' &&
              new URL(r.url()).pathname === '/diagnostics'
          )
          await page.evaluate((src) => {
            const script = document.createElement('script')
            script.src = src
            document.body.append(script)
          }, `${base}/${seed.asset}`)
          const request = await post
          assert.doesNotMatch(request.postData() ?? '', forbidden)
          assert.equal(request.headers()['referer'] ?? '', '')
          assert.equal(request.headers()['cookie'], undefined)
          await eventually(
            () =>
              Promise.resolve(
                Number(db.prepare('SELECT COUNT(*) AS n FROM reports').get()?.n)
              ),
            index + 1
          )
          const row = db
            .prepare('SELECT * FROM reports ORDER BY rowid DESC LIMIT 1')
            .get()
          assert.ok(
            row &&
              typeof row.crash === 'string' &&
              typeof row.crash_group === 'string'
          )
          assert.doesNotMatch(JSON.stringify(row), forbidden)
          const recovered = readDiagnostic({
            ...earlyReport,
            crash: JSON.parse(row.crash) as unknown
          })?.crash
          assert.ok(recovered)
          assert.equal(recovered.kind, seed.kind)
          assert.equal(recovered.release, release)
          if (recovered.kind === 'asset') {
            assert.equal(recovered.asset, seed.asset)
          } else {
            assert.equal(recovered.errorClass, seed.class)
            const first = recovered.frames[0]
            assert.equal(first.asset, seed.asset)
            assert.equal(first.line, seed.line)
            assert.ok(first.column > 0)
            assert.ok(
              seed.source?.split('\n')[first.line - 1]?.includes('throw new')
            )
            if (recovered.kind === 'exception')
              assert.equal(recovered.frames.length, 1)
            else
              assert.ok(
                recovered.frames.length >= 2 && recovered.frames.length <= 3
              )
          }
          assert.equal(
            row.crash_group,
            seed.kind === 'asset'
              ? `${release}:asset:${seed.asset}`
              : [release, seed.kind, seed.class, seed.asset, seed.line].join(
                  ':'
                )
          )
          // Another qualifying error on this same page cannot add a row.
          await page.evaluate(
            async ({ scriptBase, raw }) => {
              const { reportDiagnostic } = (await import(
                location.origin + scriptBase + '/room-diagnostics.js'
              )) as typeof import('../public/room-diagnostics.js')
              await reportDiagnostic(
                'page-error',
                {},
                JSON.parse(raw) as Parameters<typeof reportDiagnostic>[2]
              )
            },
            { scriptBase: mode === 'yes' ? base : '', raw: row.crash }
          )
          assert.deepEqual(requests, ['GET', 'POST'])
        } finally {
          await page.close()
        }
      }
    } finally {
      await browser.close()
    }
  } finally {
    server.close()
    db.close()
  }
})
