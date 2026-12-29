import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { io, type Socket } from 'socket.io-client'
import type { Browser, BrowserContext, Page } from 'playwright'
import {
  eventually,
  launchBrowser,
  record,
  startServer,
  type Server
} from './helpers.ts'

// REQ 35: a call placed or answered once the connection settings have
// served their refresh deadline refetches /config first, a failed refetch
// keeps the current settings, and settings younger than the deadline are
// not refetched. The served test timings name a one-second deadline, so a
// short wait stands in for the production fifteen minutes.

const REFRESH_MS = 1_000

interface Served {
  count: number
  fail: boolean
  /** Serves connection settings RTCPeerConnection rejects instead */
  badIce: boolean
  /** Serves this pending-call timeout when positive, so a call times out fast */
  pendingMs: number
  /** The first answer is delayed this long, so a test can load settings late */
  delayFirstMs: number
  /** Answers from this sequence number on wait until release is called */
  holdFrom: number
  release: (() => void)[]
  /** The first answer says relays follow once the page has joined */
  relayFirst: boolean
  /** The room connection each request named, in request order */
  sockets: (string | undefined)[]
}

const newServed = (): Served => ({
  count: 0,
  fail: false,
  badIce: false,
  pendingMs: 0,
  delayFirstMs: 0,
  holdFrom: 0,
  release: [],
  relayFirst: false,
  sockets: []
})

let server: Server | undefined
let browser: Browser | undefined
const contexts: BrowserContext[] = []
const rawMembers: Socket[] = []

function ready<T>(resource: T | undefined, name: string): T {
  assert.ok(resource, `${name} setup did not complete`)
  return resource
}

before(async () => {
  ;[server, browser] = await Promise.all([startServer(), launchBrowser()])
})
after(async () => {
  await browser?.close()
  await server?.stop()
})
afterEach(async () => {
  for (const member of rawMembers.splice(0)) member.disconnect()
  await Promise.all(contexts.splice(0).map((context) => context.close()))
})

/**
 * A room page behind the test's own /config answers: every answer names its
 * own sequence number in the STUN address, so a connection's configuration
 * says which answer it was built from. The fail switch makes every later
 * answer an HTTP 500. Each page gets its own context, as the room lock
 * refuses a second page that shares the first page's storage.
 */
async function openRoomPage(state: Served, room: string): Promise<Page> {
  const context = await ready(browser, 'browser').newContext({
    baseURL: ready(server, 'server').url
  })
  context.setDefaultTimeout(10_000)
  contexts.push(context)
  await context.addInitScript(record)
  const page = await context.newPage()
  await page.clock.install()
  await context.route('**/config', async (route) => {
    state.count += 1
    state.sockets.push(route.request().headers()['x-pinto-socket'])
    if (state.count === 1 && state.delayFirstMs > 0) {
      await page.clock.runFor(state.delayFirstMs)
    }
    if (state.fail) {
      await route.fulfill({
        status: 500,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'config unavailable' })
      })
      return
    }
    if (state.holdFrom > 0 && state.count >= state.holdFrom) {
      await new Promise<void>((resolve) => state.release.push(resolve))
    }
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        iceServers: state.badIce
          ? [{ urls: 42 }]
          : [{ urls: `stun:config-${String(state.count)}.invalid:3478` }],
        ...(state.relayFirst && state.count === 1
          ? { relayAfterJoin: true }
          : {}),
        timings:
          state.pendingMs > 0
            ? {
                configRefreshMs: REFRESH_MS,
                pendingCallTimeoutMs: state.pendingMs
              }
            : { configRefreshMs: REFRESH_MS }
      })
    })
  })
  await page.goto(`/room/${room}`)
  await page.locator('#call:enabled').waitFor()
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 500)
  return page
}

/** The id the page presents to the room */
const pageId = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const address = '/room-pairing.js'
    const loaded = (await import(address)) as { selfId: string }
    return loaded.selfId
  })

const outputLength = (): number => ready(server, 'server').output().length

const waitForOutput = (text: string, from: number): Promise<void> =>
  ready(server, 'server').waitForOutput(text, from)

/** Presses Join and waits until the server has the page in the room */
async function joinRoom(page: Page, room: string): Promise<void> {
  const from = outputLength()
  await page.click('#call')
  await waitForOutput(`user: ${await pageId(page)} - joined: ${room}`, from)
}

/** Presses Leave and waits until the server has the page out of the room */
async function leaveRoom(page: Page, room: string): Promise<void> {
  const from = outputLength()
  await page.click('#call')
  await waitForOutput(`user: ${await pageId(page)} - left: ${room}`, from)
}

/** The id of the page's room connection */
const socketId = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const address = '/room-pairing.js'
    const loaded = (await import(address)) as { socket: { id: string } }
    return loaded.socket.id
  })

/** The STUN addresses behind every connection the page created, oldest first */
const callServers = (page: Page): Promise<string[][][]> =>
  page.evaluate(() =>
    window.recorded.peerConnections.map((connection) =>
      (connection.getConfiguration().iceServers ?? []).map((iceServer) =>
        [iceServer.urls].flat()
      )
    )
  )

/** Whether the page shows no error */
const errorHidden = (page: Page): Promise<boolean> =>
  page.evaluate(
    () => (document.getElementById('error') as HTMLElement).hidden === true
  )

/**
 * The page's console.error entries: the first argument's text plus the
 * error argument's message and whether it carries a cause.
 */
function watchConsoleErrors(
  page: Page
): () => Promise<{ text: string; message: string; hasCause: boolean }[]> {
  const pending: Promise<{
    text: string
    message: string
    hasCause: boolean
  }>[] = []
  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const args = message.args()
    if (args.length < 2) return
    pending.push(
      Promise.all([
        args[0].jsonValue(),
        args[1].evaluate((error: unknown) => {
          const asError = error as { message?: unknown; cause?: unknown }
          return {
            message: String(asError.message),
            hasCause: asError.cause !== undefined
          }
        })
      ]).then(([text, info]) => ({ text: String(text), ...info }))
    )
  })
  return () => Promise.all(pending)
}

/** A member that joins over a raw socket, with no page of its own */
async function joinRaw(
  room: string
): Promise<{ member: Socket; memberId: string }> {
  const member = io(ready(server, 'server').url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false
  })
  rawMembers.push(member)
  await new Promise<void>((resolve, reject) => {
    member.once('connect', () => {
      resolve()
    })
    member.once('connect_error', reject)
  })
  const memberId = randomUUID()
  const from = outputLength()
  member.emit('join-room', room, memberId)
  await waitForOutput(`user: ${memberId} - joined: ${room}`, from)
  return { member, memberId }
}

void test('calls placed together share one refetch', async () => {
  const state = { ...newServed(), holdFrom: 2 }
  const room = 'shared-refetch'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  await one.clock.runFor(REFRESH_MS + 500)
  // Two members join while the page's one refetch is still held
  await joinRaw(room)
  await joinRaw(room)
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  // Let both call placements reach the shared wait before releasing it
  await sleep(300)
  for (const release of state.release.splice(0)) release()
  // Both calls are built from the single shared answer
  await eventually(
    () => callServers(one),
    [[['stun:config-2.invalid:3478']], [['stun:config-2.invalid:3478']]],
    15_000
  )
  assert.equal(state.count, 2)
})

void test('a page that joined before it had relays fetches them before its first call', async () => {
  const state = { ...newServed(), relayFirst: true }
  const room = 'relay-after-join'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  // Well inside the freshness window, the first call still refetches the
  // settings, naming the page's room connection, because the first answer
  // said relays follow once the page has joined
  await joinRaw(room)
  await eventually(
    () => callServers(one),
    [[['stun:config-2.invalid:3478']]],
    15_000
  )
  assert.equal(state.count, 2)
  assert.deepEqual(state.sockets, [undefined, await socketId(one)])
  // The second answer carried no such note, so the next call inside the
  // window uses it without another request
  await joinRaw(room)
  await eventually(
    () => callServers(one),
    [[['stun:config-2.invalid:3478']], [['stun:config-2.invalid:3478']]],
    15_000
  )
  assert.equal(state.count, 2)
})

void test('a candidate that arrives during the settings refetch reaches the call', async () => {
  const state = { ...newServed(), relayFirst: true, holdFrom: 2 }
  const room = 'refetch-candidate'
  const { member, memberId } = await joinRaw(room)
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  const sdp = await one.evaluate(async () => {
    const connection = new RTCPeerConnection()
    connection.addTransceiver('audio')
    return (await connection.createOffer()).sdp
  })
  const to = await pageId(one)
  const connectionId = 'mc_refetch'
  member.emit('signal', memberId, to, { type: 'offer', connectionId, sdp })
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  // The offer names no candidate; the only one comes while the refetch is held
  member.emit('signal', memberId, to, {
    type: 'candidate',
    connectionId,
    candidate: {
      candidate: 'candidate:1 1 udp 1 192.0.2.1 9 typ host',
      sdpMid: '0',
      sdpMLineIndex: 0
    }
  })
  await sleep(300)
  for (const release of state.release.splice(0)) release()
  await eventually(
    () =>
      one.evaluate(() =>
        window.recorded.peerConnections
          .at(-1)
          ?.remoteDescription?.sdp.includes('192.0.2.1')
      ),
    true,
    15_000
  )
  // The call is built from the refetched settings
  assert.deepEqual((await callServers(one)).at(-1), [
    ['stun:config-2.invalid:3478']
  ])
})

void test('a caller lost during the settings refetch gets no answer', async () => {
  const state = { ...newServed(), relayFirst: true, holdFrom: 2 }
  const room = 'refetch-caller-lost'
  const { member, memberId } = await joinRaw(room)
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  member.emit('signal', memberId, await pageId(one), {
    type: 'offer',
    connectionId: 'mc_lost',
    sdp: 'v=0'
  })
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  const gone = outputLength()
  member.io.engine.close()
  await waitForOutput(`user: ${memberId} - left: ${room}`, gone)
  await eventually(
    () => errorText(one),
    'Call connectionA call was interrupted. Waiting for its connection to recover.'
  )
  for (const release of state.release.splice(0)) release()
  // The call ends quietly: its notice clears and no connection is built
  await eventually(() => errorHidden(one), true)
  assert.deepEqual(await connectionStates(one), [])
})

void test('a call that cannot be placed shows the failure', async () => {
  const state = { ...newServed(), badIce: true }
  const room = 'unplaceable-call'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  await joinRaw(room)
  await eventually(
    () => errorText(one),
    'Connection problemThe call to the person who just joined could not be started.'
  )
})

void test('settings loaded late are not refetched before the deadline', async () => {
  const state = { ...newServed(), delayFirstMs: 2_000 }
  const room = 'late-load'
  // The settings answer lands about two seconds into the page's life
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  // The call that follows is well inside the freshness window: the age of
  // the settings, not the age of the page, decides
  await joinRaw(room)
  await eventually(
    () => callServers(one),
    [[['stun:config-1.invalid:3478']]],
    15_000
  )
  assert.equal(state.count, 1)
})

void test('a call placed past the settings deadline refetches them first', async () => {
  const state = newServed()
  const room = 'stale-outgoing'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  // Past the one-second test deadline, the settings are stale
  await one.clock.runFor(REFRESH_MS + 500)
  const two = await openRoomPage(state, room)
  await joinRoom(two, room)
  // Page one refreshes (answer 3) before building its call to the joiner
  await eventually(
    () => callServers(one),
    [[['stun:config-3.invalid:3478']]],
    15_000
  )
  // Page two answered with its own just-loaded settings: no fourth request
  assert.equal(state.count, 3)
})

void test('a call answered past the settings deadline refetches them first', async () => {
  const state = newServed()
  const room = 'stale-incoming'
  const staying = await openRoomPage(state, room)
  await joinRoom(staying, room)
  const rejoining = await openRoomPage(state, room)
  await joinRoom(rejoining, room)
  // The fresh call between them settles on the first two answers
  await eventually(
    () => callServers(staying),
    [[['stun:config-1.invalid:3478']]],
    15_000
  )
  await eventually(
    () => callServers(rejoining),
    [[['stun:config-2.invalid:3478']]],
    15_000
  )
  await staying.clock.runFor(REFRESH_MS + 500)
  await rejoining.clock.runFor(REFRESH_MS + 500)
  // The rejoin makes the staying page call again: it refreshes (answer 3)
  // before placing the call, and the rejoining page refreshes (answer 4)
  // before answering it
  await leaveRoom(rejoining, room)
  await joinRoom(rejoining, room)
  await eventually(
    async () => (await callServers(staying)).at(-1),
    [['stun:config-3.invalid:3478']],
    15_000
  )
  await eventually(
    async () => (await callServers(rejoining)).at(-1),
    [['stun:config-4.invalid:3478']],
    15_000
  )
  assert.equal(state.count, 4)
})

void test('a call placed with fresh settings does not refetch them', async () => {
  const state = newServed()
  const room = 'fresh-settings'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  const two = await openRoomPage(state, room)
  await joinRoom(two, room)
  await eventually(
    () => callServers(one),
    [[['stun:config-1.invalid:3478']]],
    15_000
  )
  await eventually(
    () => callServers(two),
    [[['stun:config-2.invalid:3478']]],
    15_000
  )
  // Two deadlines pass with the call up: no further request is made
  await one.clock.runFor(2 * REFRESH_MS + 500)
  await two.clock.runFor(2 * REFRESH_MS + 500)
  assert.equal(state.count, 2)
})

void test('a failed refetch keeps the current settings for the call', async () => {
  const state = newServed()
  const room = 'stale-failure'
  const one = await openRoomPage(state, room)
  const loggedErrors = watchConsoleErrors(one)
  await joinRoom(one, room)
  await one.clock.runFor(REFRESH_MS + 500)
  state.fail = true
  // A member joins over a raw socket; the page's refetch fails, and the
  // call still starts on the settings the page already had
  await joinRaw(room)
  // The failed refetch is the second request; the kept settings build the call
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  await eventually(
    () => callServers(one),
    [[['stun:config-1.invalid:3478']]],
    15_000
  )
  assert.equal(await errorHidden(one), true)
  // The failure is logged with the server's answer as its reason
  const entries = await loggedErrors()
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.text, 'Connection settings could not be refreshed')
  assert.equal(
    entries[0]?.message,
    'Connection settings could not be loaded (500).'
  )
})

void test('an unanswered refetch keeps the current settings and logs the cause', async () => {
  const state = { ...newServed(), holdFrom: 2 }
  const room = 'stale-silence'
  const one = await openRoomPage(state, room)
  const loggedErrors = watchConsoleErrors(one)
  await joinRoom(one, room)
  await one.clock.runFor(REFRESH_MS + 500)
  // The second answer is held past the page's ten-second request budget
  await joinRaw(room)
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  await one.clock.runFor(10_001)
  // Once the refresh gives up, the kept settings still build the call
  await eventually(
    () => callServers(one),
    [[['stun:config-1.invalid:3478']]],
    20_000
  )
  const entries = await loggedErrors()
  assert.equal(entries.length, 1)
  assert.equal(entries[0]?.text, 'Connection settings could not be refreshed')
  assert.equal(
    entries[0]?.message,
    'Connection settings could not be loaded (no answer within 10 seconds).'
  )
  assert.equal(entries[0]?.hasCause, true)
})

/** The error the page shows, when one is shown */
const errorText = (page: Page): Promise<string | null> =>
  page.evaluate(() => {
    const shown = document.getElementById('error') as HTMLElement
    return shown.hidden === true ? null : shown.textContent
  })

/** The state of every connection the page built, oldest first */
const connectionStates = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    window.recorded.peerConnections.map(
      (connection) => connection.connectionState
    )
  )

void test('an offer that cannot be answered shows the failure', async () => {
  const state = { ...newServed(), badIce: true }
  const room = 'unanswerable-offer'
  const member = io(ready(server, 'server').url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false
  })
  rawMembers.push(member)
  await new Promise<void>((resolve, reject) => {
    member.once('connect', () => {
      resolve()
    })
    member.once('connect_error', reject)
  })
  const memberId = randomUUID()
  const from = outputLength()
  member.emit('join-room', room, memberId)
  await waitForOutput(`user: ${memberId} - joined: ${room}`, from)
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  await sleep(300)
  // The existing member's offer cannot be answered on the served settings
  member.emit('signal', memberId, await pageId(one), {
    type: 'offer',
    connectionId: 'mc_bad',
    sdp: 'v=0'
  })
  await eventually(
    () => errorText(one),
    "Connection problemA call could not be answered: Failed to construct 'RTCPeerConnection': '42' is not a valid URL.",
    15_000
  )
})

void test('a member leaving during the settings refresh gets no call', async () => {
  const state = { ...newServed(), holdFrom: 2 }
  const room = 'refresh-departure'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  await one.clock.runFor(REFRESH_MS + 500)
  // The member joins and leaves again while the page's refetch is held
  const member = io(ready(server, 'server').url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false
  })
  rawMembers.push(member)
  await new Promise<void>((resolve, reject) => {
    member.once('connect', () => {
      resolve()
    })
    member.once('connect_error', reject)
  })
  const memberId = randomUUID()
  const from = outputLength()
  member.emit('join-room', room, memberId)
  await waitForOutput(`user: ${memberId} - joined: ${room}`, from)
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  // Let the call placement reach the shared wait, then take the member away
  await sleep(300)
  member.disconnect()
  const gone = outputLength()
  await waitForOutput(`user: ${memberId} - left: ${room}`, gone)
  for (const release of state.release.splice(0)) release()
  // The built call is retired on the post-refresh check, never added
  await eventually(
    () => connectionStates(one).then((states) => states.length),
    1,
    15_000
  )
  await eventually(() => connectionStates(one), ['closed'], 15_000)
  assert.equal(state.count, 2)
})

void test('a member leaving during the retried call refresh gets no fresh call', async () => {
  const state = { ...newServed(), holdFrom: 3, pendingMs: 2_000 }
  const room = 'retry-departure'
  const one = await openRoomPage(state, room)
  await joinRoom(one, room)
  await one.clock.runFor(REFRESH_MS + 500)
  // The member joins; the page calls it on refreshed settings (answer 2)
  const member = io(ready(server, 'server').url, {
    transports: ['websocket'],
    forceNew: true,
    reconnection: false
  })
  rawMembers.push(member)
  await new Promise<void>((resolve, reject) => {
    member.once('connect', () => {
      resolve()
    })
    member.once('connect_error', reject)
  })
  const memberId = randomUUID()
  const from = outputLength()
  member.emit('join-room', room, memberId)
  await waitForOutput(`user: ${memberId} - joined: ${room}`, from)
  await eventually(() => Promise.resolve(state.count), 2, 15_000)
  await eventually(() => callServers(one), [[['stun:config-2.invalid:3478']]])
  // The pending call times out; the retry's own refetch (answer 3) is held
  await one.clock.runFor(state.pendingMs + 1)
  await eventually(() => Promise.resolve(state.count), 3, 15_000)
  // The member leaves while the retry waits on the held refresh
  await sleep(300)
  member.disconnect()
  const gone = outputLength()
  await waitForOutput(`user: ${memberId} - left: ${room}`, gone)
  for (const release of state.release.splice(0)) release()
  await eventually(
    () => errorText(one),
    'Call connectionA call could not be established in time. Trying once more.',
    15_000
  )
  await eventually(() => connectionStates(one), ['closed', 'closed'])
  // A wrongly-added fresh call would time out and replace the notice
  await one.clock.runFor(state.pendingMs + 500)
  assert.equal(
    await errorText(one),
    'Call connectionA call could not be established in time. Trying once more.'
  )
  assert.equal(state.count, 3)
})
