import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { test } from 'node:test'
import { Server } from 'socket.io'
import { io, type Socket } from 'socket.io-client'
import {
  limitSignal,
  listenForSignals,
  signalAllowance
} from '../src/connection-allowance.ts'
import { eventually } from './helpers.ts'

void test('a setup limit on one room connection neither blocks another nor lasts past refill', async () => {
  const http = createServer()
  const sockets = new Server(http)
  const clients: Socket[] = []
  let clock = 0
  const refused: string[] = []

  sockets.on('connection', (socket) => {
    // A one-message allowance exercises the production socket handler
    // without sending more than a few ordinary setup messages.
    const read = limitSignal(
      signalAllowance(1, 10),
      1,
      (message) => ({ signal: message, chars: 1 }),
      (reason) => refused.push(reason)
    )
    listenForSignals(
      socket,
      read,
      (from, to, signal) => sockets.to(to).emit('signal', from, signal),
      () => clock
    )
  })
  http.listen(0, '127.0.0.1')
  try {
    await once(http, 'listening')
    const address = http.address()
    assert.ok(address && typeof address !== 'string')
    const url = `http://127.0.0.1:${String(address.port)}`
    const connect = async () => {
      const client = io(url, { transports: ['websocket'], forceNew: true })
      clients.push(client)
      await new Promise<void>((resolve, reject) => {
        client.once('connect', resolve)
        client.once('connect_error', reject)
      })
      const id = client.id
      assert.ok(id)
      return { client, id }
    }
    const [a, b] = await Promise.all([connect(), connect()])
    const atA: unknown[][] = []
    const atB: unknown[][] = []
    a.client.on('signal', (...args: unknown[]) => atA.push(args))
    b.client.on('signal', (...args: unknown[]) => atB.push(args))

    a.client.emit('signal', a.id, b.id, 'offer')
    await eventually(() => Promise.resolve(atB), [[a.id, 'offer']])
    a.client.emit('signal', a.id, b.id, 'candidate')
    await eventually(
      () => Promise.resolve(refused),
      ['signal refused: sending too fast']
    )

    b.client.emit('signal', b.id, a.id, 'answer')
    await eventually(() => Promise.resolve(atA), [[b.id, 'answer']])
    assert.deepEqual(atB, [[a.id, 'offer']])

    clock += 10
    a.client.emit('signal', a.id, b.id, 'candidate')
    await eventually(
      () => Promise.resolve(atB),
      [
        [a.id, 'offer'],
        [a.id, 'candidate']
      ]
    )
    assert.deepEqual(refused, ['signal refused: sending too fast'])
  } finally {
    for (const client of clients) client.disconnect()
    await sockets.close()
  }
})
