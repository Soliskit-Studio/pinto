import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { io, type Socket } from 'socket.io-client'
import { freePort, startServer, type Server } from './helpers.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const HOST_NEEDED =
  'This room starts when its host joins. Try again once the host is in.'

/** Runs src/index.ts with the given settings and expects it not to start */
async function refusedStart(env: NodeJS.ProcessEnv) {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: '',
    PORT: String(await freePort()),
    ...env
  }
  delete childEnv.NODE_TEST_CONTEXT
  const child = spawnSync(process.execPath, ['src/index.ts'], {
    cwd: root,
    env: childEnv,
    encoding: 'utf8',
    timeout: 30_000
  })
  assert.equal(child.status, 1, child.stdout + child.stderr)
  return child.stderr
}

void test('the server refuses to start with half of the sign-in settings', async () => {
  assert.match(
    await refusedStart({ SALUTANT_ORIGIN: 'https://salutant.example.com' }),
    /Pinto cannot start: Set both SALUTANT_ORIGIN and PINTO_ORIGIN, or unset both to turn host sign-in off\./
  )
  assert.match(
    await refusedStart({
      SALUTANT_ORIGIN: 'https://salutant.example.com/',
      PINTO_ORIGIN: 'https://meet.example.com'
    }),
    /Pinto cannot start: SALUTANT_ORIGIN must be an exact origin/
  )
})

void describe('without sign-in settings', () => {
  let server: Server
  before(async () => {
    server = await startServer({ PINTO_TEST_TIMINGS: '' })
  })
  after(async () => {
    await server.stop()
  })

  void test('the sign-in pages say sign-in is not set up', async () => {
    for (const path of ['/sign-in', '/auth/callback?code=x']) {
      const response = await fetch(server.url + path, { redirect: 'manual' })
      assert.equal(response.status, 404, path)
      assert.equal(
        await response.text(),
        'Host sign-in is not set up on this server.'
      )
    }
  })
})

void describe('with sign-in settings', () => {
  // A stand-in for Salutant that redeems the code "good" for any secret
  const salutant = http.createServer((req, res) => {
    let raw = ''
    req.setEncoding('utf8').on('data', (chunk: string) => {
      raw += chunk
    })
    req.on('end', () => {
      const { code } = JSON.parse(raw) as { code?: unknown }
      res
        .writeHead(code === 'good' ? 200 : 400, {
          'Content-Type': 'application/json'
        })
        .end(JSON.stringify({ sub: 'owner@example.com', epoch: 1 }))
    })
  })
  let server: Server
  const sockets: Socket[] = []
  before(async () => {
    await new Promise<void>((resolve) =>
      salutant.listen(0, '127.0.0.1', resolve)
    )
    const { port } = salutant.address() as AddressInfo
    server = await startServer({
      PINTO_TEST_TIMINGS: '',
      SALUTANT_ORIGIN: `http://127.0.0.1:${String(port)}`,
      PINTO_ORIGIN: 'https://meet.example.com'
    })
  })
  after(async () => {
    for (const socket of sockets) socket.disconnect()
    await server.stop()
    salutant.close()
  })

  async function connect(cookie?: string) {
    const socket = io(server.url, {
      transports: ['websocket'],
      forceNew: true,
      reconnection: false,
      extraHeaders: cookie === undefined ? {} : { cookie }
    })
    sockets.push(socket)
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve)
      socket.once('connect_error', reject)
    })
    return socket
  }

  function join(socket: Socket, room: string, id: string) {
    return new Promise<unknown>((resolve) => {
      socket.emit('join-room', room, id, resolve)
    })
  }

  async function signIn(code = 'good') {
    const started = await fetch(server.url + '/sign-in', { redirect: 'manual' })
    assert.equal(started.status, 303)
    const location = new URL(started.headers.get('location') ?? '')
    assert.equal(location.searchParams.get('app'), 'https://meet.example.com')
    const secret = /pinto_sign_in=([^;]+)/.exec(
      started.headers.get('set-cookie') ?? ''
    )?.[1]
    assert.ok(secret)
    return fetch(`${server.url}/auth/callback?code=${code}`, {
      redirect: 'manual',
      headers: { cookie: `pinto_sign_in=${secret}` }
    })
  }

  void test('a signed-in host starts a room, and a guest then joins it', async () => {
    const done = await signIn()
    assert.equal(done.status, 303)
    assert.equal(done.headers.get('location'), '/')
    const session = /pinto_host=[^;]+/.exec(
      done.headers.get('set-cookie') ?? ''
    )?.[0]
    assert.ok(session)

    const guest = await connect()
    const outputStart = server.output().length
    const refusal = await new Promise((resolve) => {
      guest.emit('join-room', 'planning', 'guest-1', (...answer: unknown[]) => {
        resolve(answer)
      })
    })
    // True tells the page that its next Join needs a new connection
    assert.deepEqual(refusal, [HOST_NEEDED, true])
    await server.waitForOutput(
      'join-room refused: no host signed in',
      outputStart
    )

    const host = await connect(`other=1; ${session}`)
    assert.deepEqual(await join(host, 'planning', 'host-1'), [])
    assert.deepEqual(await join(guest, 'planning', 'guest-1'), [['host-1', 1]])
  })

  void test('a refused code sets no session, and its cookie starts no room', async () => {
    const done = await signIn('bad')
    assert.equal(done.status, 400)
    assert.equal(
      await done.text(),
      'Sign-in could not be completed. Sign in again.'
    )
    assert.equal(done.headers.get('set-cookie'), null)
    const stranger = await connect('pinto_host=made-up')
    assert.equal(await join(stranger, 'empty room', 'stranger-1'), HOST_NEEDED)
  })
})
