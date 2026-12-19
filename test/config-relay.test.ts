import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import { io, type Socket } from 'socket.io-client'
import { startServer, type Server } from './helpers.ts'

// REQ 37: Twilio relay credentials go only to a page whose room connection
// holds an id in a room. Any other /config request gets the public STUN
// server, with a note when relays are configured, and every /config answer
// is marked no-store. One address gets at most 20 relay answers a minute.

const PUBLIC_STUN = [{ urls: 'stun:stun.l.google.com:19302' }]
const RELAY = [
  {
    urls: 'turn:relay.invalid:3478',
    username: 'relay-user',
    credential: 'relay-secret'
  }
]
const TOKEN_LINE = 'Twilio token requested'
const stub = new URL('./twilio-fetch-stub.helper.mjs', import.meta.url).href

const servers: Server[] = []
const sockets: Socket[] = []
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.disconnect()
  await Promise.all(servers.splice(0).map((server) => server.stop()))
})

/** A server with Twilio set, whose token requests the stub answers */
async function relayServer(): Promise<Server> {
  const server = await startServer({
    TWILIO_ACCOUNT_SID: 'ACtest',
    TWILIO_AUTH_TOKEN: 'test-token',
    PINTO_TEST_TIMINGS: '',
    NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${stub}`]
      .filter((option) => option !== undefined && option !== '')
      .join(' ')
  })
  servers.push(server)
  return server
}

/** Connects a room connection over WebSocket only */
async function connect(server: Server): Promise<Socket> {
  const socket = io(server.url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false
  })
  sockets.push(socket)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => {
      resolve()
    })
    socket.once('connect_error', reject)
  })
  return socket
}

/** Connects and joins a room, and waits until the server has the id in it */
async function joined(server: Server, room: string): Promise<Socket> {
  const socket = await connect(server)
  const userId = `peer-${String(sockets.length)}`
  const from = server.output().length
  socket.emit('join-room', room, userId)
  await server.waitForOutput(`user: ${userId} - joined: ${room}`, from)
  return socket
}

/** Requests /config, naming a room connection when one is given */
function config(server: Server, socketId?: string): Promise<Response> {
  return fetch(`${server.url}/config`, {
    headers: socketId === undefined ? {} : { 'X-Pinto-Socket': socketId }
  })
}

void test('without Twilio, /config gives the public STUN server and is never cached', async () => {
  const server = await startServer({ PINTO_TEST_TIMINGS: '' })
  servers.push(server)
  const socket = await joined(server, 'no-relay')
  for (const socketId of [undefined, String(socket.id)]) {
    const response = await config(server, socketId)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { iceServers: PUBLIC_STUN })
  }
})

void test('with Twilio, a page that has not joined gets the public STUN server and a note', async () => {
  const server = await relayServer()
  const waiting = await connect(server)
  // No header, an unknown connection, and a connection with no id in a room
  for (const socketId of [undefined, 'not-a-connection', String(waiting.id)]) {
    const response = await config(server, socketId)
    assert.equal(response.status, 200, String(socketId))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), {
      iceServers: PUBLIC_STUN,
      relayAfterJoin: true
    })
  }
  assert.ok(!server.output().includes(TOKEN_LINE), 'Twilio was never asked')
})

void test('a room connection that holds an id gets the relay servers', async () => {
  const server = await relayServer()
  const socket = await joined(server, 'relay-room')
  const response = await config(server, String(socket.id))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { iceServers: RELAY })
  assert.equal(server.output().split(TOKEN_LINE).length - 1, 1)
})

void test('the relay servers stop once the room connection is gone', async () => {
  const server = await relayServer()
  const socket = await joined(server, 'leaving-room')
  const socketId = String(socket.id)
  assert.deepEqual(await (await config(server, socketId)).json(), {
    iceServers: RELAY
  })
  const from = server.output().length
  socket.disconnect()
  await server.waitForOutput('left: leaving-room', from)
  assert.deepEqual(await (await config(server, socketId)).json(), {
    iceServers: PUBLIC_STUN,
    relayAfterJoin: true
  })
})

void test('one address gets at most 20 relay answers a minute', async () => {
  const server = await relayServer()
  const socket = await joined(server, 'busy-room')
  const socketId = String(socket.id)
  for (let answer = 1; answer <= 20; answer++) {
    const response = await config(server, socketId)
    assert.equal(response.status, 200, `answer ${String(answer)}`)
    assert.deepEqual(await response.json(), { iceServers: RELAY })
  }
  const refused = await config(server, socketId)
  assert.equal(refused.status, 429)
  assert.equal(refused.headers.get('retry-after'), '60')
  assert.equal(refused.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await refused.json(), {
    error: 'Too many requests for connection settings. Try again soon.'
  })
  // The cap covers relay answers only; the public answer is unaffected
  const open = await config(server)
  assert.equal(open.status, 200)
  assert.deepEqual(await open.json(), {
    iceServers: PUBLIC_STUN,
    relayAfterJoin: true
  })
})
