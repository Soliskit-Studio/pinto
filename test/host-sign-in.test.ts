import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import type { Request, Response } from 'express'
import {
  createHostSignIn,
  readHostSignInSettings
} from '../src/host-sign-in.ts'

const PINTO = 'https://meet.example.com'

// A stand-in for Salutant's redeem endpoint. Each test sets its answer and
// reads what the last redemption sent.
let answer: (body: Record<string, unknown>) => {
  status: number
  text: string
} = () => ({ status: 500, text: '' })
let lastBody: Record<string, unknown> | undefined
const salutant = http.createServer((req, res) => {
  let raw = ''
  req.setEncoding('utf8').on('data', (chunk: string) => {
    raw += chunk
  })
  req.on('end', () => {
    if (
      req.method !== 'POST' ||
      req.url !== '/v1/redeem' ||
      req.headers['content-type'] !== 'application/json'
    ) {
      res.writeHead(404).end()
      return
    }
    lastBody = JSON.parse(raw) as Record<string, unknown>
    const { status, text } = answer(lastBody)
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(text)
  })
})
let salutantOrigin = ''
before(async () => {
  await new Promise<void>((resolve) => salutant.listen(0, '127.0.0.1', resolve))
  const { port } = salutant.address() as AddressInfo
  salutantOrigin = `http://127.0.0.1:${String(port)}`
})
after(() => {
  salutant.close()
})

const signedIn = (epoch: number) => () => ({
  status: 200,
  text: JSON.stringify({ sub: 'owner@example.com', epoch })
})

interface Recorded {
  status: number
  type: string
  text: string
  location: string
  cookies: string[]
}

function call(
  handler: (req: Request, res: Response) => unknown,
  query: Record<string, unknown> = {},
  cookie?: string
) {
  const recorded: Recorded = {
    status: 200,
    type: '',
    text: '',
    location: '',
    cookies: []
  }
  const res = {
    status(code: number) {
      recorded.status = code
      return res
    },
    type(value: string) {
      recorded.type = value
      return res
    },
    send(text: string) {
      recorded.text = text
      return res
    },
    set(name: string, value: string) {
      assert.equal(name, 'Set-Cookie')
      recorded.cookies.push(value)
      return res
    },
    append(name: string, value: string) {
      assert.equal(name, 'Set-Cookie')
      recorded.cookies.push(value)
      return res
    },
    redirect(code: number, location: string) {
      recorded.status = code
      recorded.location = location
    }
  }
  const req = { query, headers: { cookie } }
  return Promise.resolve(
    handler(req as unknown as Request, res as unknown as Response)
  ).then(() => recorded)
}

const cookieValue = (cookies: string[], name: string) =>
  cookies
    .map((c) => new RegExp(`^${name}=([^;]*)`).exec(c)?.[1])
    .find((v) => v !== undefined)

/** Starts a sign-in and returns the secret the browser would keep */
async function startSecret(signIn: ReturnType<typeof createHostSignIn>) {
  const started = await call(signIn.start)
  const secret = cookieValue(started.cookies, 'pinto_sign_in')
  assert.ok(secret)
  return secret
}

/** Runs a whole sign-in and returns the session cookie it set */
async function signInOnce(signIn: ReturnType<typeof createHostSignIn>) {
  const secret = await startSecret(signIn)
  const done = await call(
    signIn.callback,
    { code: 'good' },
    `pinto_sign_in=${secret}`
  )
  assert.equal(done.status, 303, done.text)
  const session = cookieValue(done.cookies, 'pinto_host')
  assert.ok(session)
  return `pinto_host=${session}`
}

void test('no settings turn sign-in off; one alone or a non-origin is refused', () => {
  assert.equal(readHostSignInSettings({}), undefined)
  assert.equal(
    readHostSignInSettings({ SALUTANT_ORIGIN: '', PINTO_ORIGIN: '' }),
    undefined
  )
  const both =
    'Set both SALUTANT_ORIGIN and PINTO_ORIGIN, or unset both to turn host sign-in off.'
  assert.equal(readHostSignInSettings({ SALUTANT_ORIGIN: PINTO }), both)
  assert.equal(readHostSignInSettings({ PINTO_ORIGIN: PINTO }), both)
  assert.equal(
    readHostSignInSettings({
      SALUTANT_ORIGIN: 'https://salutant.example.com/path',
      PINTO_ORIGIN: PINTO
    }),
    'SALUTANT_ORIGIN must be an exact origin, such as https://example.com, with no path.'
  )
  assert.equal(
    readHostSignInSettings({
      SALUTANT_ORIGIN: 'https://salutant.example.com',
      PINTO_ORIGIN: 'not a url'
    }),
    'PINTO_ORIGIN must be an exact origin, such as https://example.com, with no path.'
  )
  assert.deepEqual(
    readHostSignInSettings({
      SALUTANT_ORIGIN: 'https://salutant.example.com',
      PINTO_ORIGIN: PINTO
    }),
    { salutantOrigin: 'https://salutant.example.com', pintoOrigin: PINTO }
  )
})

void test('with sign-in off, anyone may start a room and the sign-in pages say so', async () => {
  const signIn = createHostSignIn(undefined)
  assert.equal(signIn.mayStartRoom(undefined), true)
  for (const handler of [signIn.start, signIn.callback]) {
    const page = await call(handler)
    assert.equal(page.status, 404)
    assert.equal(page.text, 'Host sign-in is not set up on this server.')
    assert.equal(page.type, 'text')
  }
})

void test('starting sends the browser to Salutant with the hash of a cookie secret', async () => {
  const signIn = createHostSignIn({ salutantOrigin, pintoOrigin: PINTO })
  const started = await call(signIn.start)
  assert.equal(started.status, 303)
  const secret = cookieValue(started.cookies, 'pinto_sign_in')
  assert.ok(secret && secret.length >= 43)
  assert.match(
    started.cookies[0],
    /; Path=\/auth\/callback; Max-Age=1800; Secure; HttpOnly; SameSite=Lax$/
  )
  const page = new URL(started.location)
  assert.equal(page.origin, salutantOrigin)
  assert.equal(page.pathname, '/')
  assert.equal(page.searchParams.get('app'), PINTO)
  assert.equal(
    page.searchParams.get('state'),
    createHash('sha256').update(secret).digest('base64url')
  )
  assert.notEqual(await startSecret(signIn), secret)
})

void test('a redeemed code signs the host in, and only that cookie may start a room', async () => {
  answer = signedIn(1)
  const signIn = createHostSignIn({ salutantOrigin, pintoOrigin: PINTO })
  const secret = await startSecret(signIn)
  const done = await call(
    signIn.callback,
    { code: 'good' },
    `other=1; pinto_sign_in=${secret}`
  )
  assert.deepEqual(lastBody, {
    code: 'good',
    verifier: secret,
    appOrigin: PINTO
  })
  assert.equal(done.status, 303)
  assert.equal(done.location, '/')
  assert.equal(
    done.cookies[0],
    'pinto_sign_in=; Path=/auth/callback; Max-Age=0; Secure; HttpOnly; SameSite=Lax'
  )
  assert.match(
    done.cookies[1],
    /^pinto_host=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=86400; Secure; HttpOnly; SameSite=Lax$/
  )
  const session = `pinto_host=${String(cookieValue(done.cookies, 'pinto_host'))}`
  assert.equal(signIn.mayStartRoom(session), true)
  assert.equal(signIn.mayStartRoom(`a=b; ${session}`), true)
  assert.equal(signIn.mayStartRoom(undefined), false)
  assert.equal(signIn.mayStartRoom('pinto_host=someone-else'), false)
  assert.equal(signIn.mayStartRoom('other=1'), false)
})

void test('a callback without its code or its cookie signs nobody in', async () => {
  answer = signedIn(1)
  const signIn = createHostSignIn({ salutantOrigin, pintoOrigin: PINTO })
  const secret = await startSecret(signIn)
  lastBody = undefined
  for (const [query, cookie] of [
    [{}, `pinto_sign_in=${secret}`],
    [{ code: '' }, `pinto_sign_in=${secret}`],
    [{ code: ['a', 'b'] }, `pinto_sign_in=${secret}`],
    [{ code: 'good' }, undefined],
    [{ code: 'good' }, 'pinto_sign_in=']
  ] as const) {
    const page = await call(signIn.callback, query, cookie)
    assert.equal(page.status, 400)
    assert.equal(
      page.text,
      'This sign-in was opened in another browser or has expired. Sign in again.'
    )
    assert.equal(page.type, 'text')
    assert.deepEqual(page.cookies, [])
  }
  assert.equal(lastBody, undefined)
})

void test('a refused, malformed or unreachable redemption signs nobody in', async () => {
  const refusals = [
    () => ({ status: 400, text: JSON.stringify({ error: 'invalid' }) }),
    () => ({
      status: 500,
      text: JSON.stringify({ sub: 'owner@example.com', epoch: 1 })
    }),
    () => ({ status: 200, text: 'null' }),
    () => ({ status: 200, text: 'not json' }),
    () => ({ status: 200, text: JSON.stringify({ epoch: 1 }) }),
    () => ({ status: 200, text: JSON.stringify({ sub: 'a', epoch: '1' }) }),
    () => ({ status: 200, text: JSON.stringify({ sub: 'a', epoch: 1.5 }) })
  ]
  for (const refusal of refusals) {
    answer = refusal
    const signIn = createHostSignIn({ salutantOrigin, pintoOrigin: PINTO })
    const secret = await startSecret(signIn)
    const page = await call(
      signIn.callback,
      { code: 'good' },
      `pinto_sign_in=${secret}`
    )
    assert.equal(page.status, 400)
    assert.equal(page.text, 'Sign-in could not be completed. Sign in again.')
    assert.equal(page.type, 'text')
    assert.deepEqual(page.cookies, [])
  }
  // Nothing listens on the closed server's port
  const closed = http.createServer()
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve))
  const { port } = closed.address() as AddressInfo
  await new Promise((resolve) => closed.close(resolve))
  const signIn = createHostSignIn({
    salutantOrigin: `http://127.0.0.1:${String(port)}`,
    pintoOrigin: PINTO
  })
  const secret = await startSecret(signIn)
  const page = await call(
    signIn.callback,
    { code: 'good' },
    `pinto_sign_in=${secret}`
  )
  assert.equal(page.status, 400)
  assert.equal(page.text, 'Sign-in could not be completed. Sign in again.')
})

void test('a higher epoch signs out older sessions, and a lower one is refused', async () => {
  const signIn = createHostSignIn({ salutantOrigin, pintoOrigin: PINTO })
  answer = signedIn(1)
  const first = await signInOnce(signIn)
  const second = await signInOnce(signIn)
  assert.equal(signIn.mayStartRoom(first), true)
  assert.equal(signIn.mayStartRoom(second), true)
  answer = signedIn(2)
  const raised = await signInOnce(signIn)
  assert.equal(signIn.mayStartRoom(first), false)
  assert.equal(signIn.mayStartRoom(second), false)
  assert.equal(signIn.mayStartRoom(raised), true)
  answer = signedIn(1)
  const secret = await startSecret(signIn)
  const stale = await call(
    signIn.callback,
    { code: 'good' },
    `pinto_sign_in=${secret}`
  )
  assert.equal(stale.status, 400)
  assert.equal(stale.text, 'Sign-in could not be completed. Sign in again.')
  assert.equal(signIn.mayStartRoom(raised), true)
})

void test('a session lasts 24 hours, and expired ones are dropped at the next sign-in', async () => {
  let clock = 1_000_000
  const signIn = createHostSignIn(
    { salutantOrigin, pintoOrigin: PINTO },
    () => clock
  )
  answer = signedIn(1)
  const early = await signInOnce(signIn)
  clock += 60 * 60 * 1000
  const later = await signInOnce(signIn)
  clock += 23 * 60 * 60 * 1000 - 1
  assert.equal(signIn.mayStartRoom(early), true)
  clock += 1
  assert.equal(signIn.mayStartRoom(early), false)
  assert.equal(signIn.mayStartRoom(later), true)
  // The next sign-in drops the expired session and keeps the live one
  const next = await signInOnce(signIn)
  assert.equal(signIn.mayStartRoom(later), true)
  assert.equal(signIn.mayStartRoom(next), true)
  clock -= 1
  assert.equal(signIn.mayStartRoom(early), false)
})
