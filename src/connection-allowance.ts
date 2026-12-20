import type { Socket } from 'socket.io'

// Count attempts in a rolling window without keeping rejected attempts.
export function joinAllowance(limit: number, windowMs: number) {
  const joins: number[] = []
  return (now: number): boolean => {
    while (joins.length > 0 && now - joins[0] >= windowMs) joins.shift()
    if (joins.length >= limit) return false
    joins.push(now)
    return true
  }
}

// Leave room to send a maximum-size description and candidate to each
// other member when a full room establishes its calls.
export function fullRoomSignalBurst(membersPerRoom: number, maxChars: number) {
  return (membersPerRoom - 1) * 2 * maxChars
}

// Each connection starts with room for a burst, then earns its allowance
// back over time without being able to bank more than one burst.
export function signalAllowance(burst: number, refillMs: number) {
  let available = burst
  let last = 0
  return (now: number, cost: number): boolean => {
    available = Math.min(burst, available + ((now - last) * burst) / refillMs)
    last = now
    if (cost > available) return false
    available -= cost
    return true
  }
}

// Spend a minimum before inspecting an event, then charge the forwarded
// message's size. A rejected event still spends its minimum when available.
export function limitSignal<T>(
  take: (now: number, cost: number) => boolean,
  minimum: number,
  read: (message: unknown) => { signal: T; chars: number } | undefined,
  refuse: (reason: string) => void
) {
  return (now: number, from: unknown, to: unknown, message: unknown) => {
    if (!take(now, minimum)) {
      refuse('signal refused: sending too fast')
      return undefined
    }
    if (typeof from !== 'string' || typeof to !== 'string') {
      refuse('signal needs a sender and a receiver')
      return undefined
    }
    const setup = read(message)
    if (!setup) {
      refuse('signal refused: not a call setup message')
      return undefined
    }
    if (!take(now, Math.max(0, setup.chars - minimum))) {
      refuse('signal refused: sending too fast')
      return undefined
    }
    return { from, to, signal: setup.signal }
  }
}

// Only setup messages that pass the policy reach the room relay.
export function listenForSignals<T>(
  socket: Pick<Socket, 'on'>,
  read: (
    now: number,
    from: unknown,
    to: unknown,
    message: unknown
  ) => { from: string; to: string; signal: T } | undefined,
  forward: (from: string, to: string, signal: T) => void,
  now = () => performance.now()
): void {
  socket.on('signal', (from: unknown, to: unknown, message: unknown) => {
    const setup = read(now(), from, to, message)
    if (setup) forward(setup.from, setup.to, setup.signal)
  })
}
