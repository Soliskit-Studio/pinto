// @ts-check
// The server config: request, shortened test timings and the timing constants.
// The request starts at module load and overlaps the first paint instead of
// blocking module evaluation; modules that need the answer see it through the
// live bindings below, which loadConfig fills in before configPromise resolves.

/**
 * One timing from the server config, or the fallback when the value is
 * missing or not a positive finite number of milliseconds.
 * @param {unknown} configJson
 * @param {'joinRetryMs' | 'requestTimeoutMs' | 'transportRetryDelayMs' | 'transportRetryDelayMaxMs' | 'pendingCallTimeoutMs' | 'configRefreshMs'} key
 * @param {number} fallback
 */
function configTiming(configJson, key, fallback) {
  if (typeof configJson !== 'object' || configJson === null) return fallback
  if (!('timings' in configJson)) return fallback
  const timings = configJson.timings
  if (typeof timings !== 'object' || timings === null) return fallback
  if (!(key in timings)) return fallback
  const value = /** @type {unknown} */ (Reflect.get(timings, key))
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback
}

// The whole /config exchange - request and response body - is bounded.
// 10 s leaves room for the server's own 5 s relay-fetch fallback plus
// network margin; it is a budget, not a delivery guarantee for every
// network.
const CONFIG_REQUEST_TIMEOUT_MS = 10_000

// relayAfterJoin marks settings served before this page's room connection
// held an id: the server gives Twilio relay credentials only to a joined
// connection, so the first call after joining fetches the settings again.
/** @type {{ iceServers: RTCIceServer[], relayAfterJoin?: boolean }} */
export let config = { iceServers: [] }

// Test suites can ask the server for shortened timings; production serves
// none and the page keeps the fallback values.
export let JOIN_RETRY_DELAY_MS = 2_000

export let REQUEST_TIMEOUT_MS = 5_000

export let TRANSPORT_RETRY_DELAY_MS = 1_000

export let TRANSPORT_RETRY_DELAY_MAX_MS = 5_000

// A call that never reaches a working connection ends visibly after this.
// 30 s covers the auto-answer plus connection setup with slow-network margin;
// it is a starting value, not a measured limit.
export let PENDING_CALL_TIMEOUT_MS = 30_000

// How long a fetched config serves new calls before it is refreshed. The
// server asks Twilio for credentials with a one-hour lifetime and can serve
// an answer it has held for half of that, so refreshing once the settings
// are fifteen minutes old keeps every call inside the credentials' hour.
export let CONFIG_REFRESH_MS = 900_000

// When the settings were last loaded, on this page's own clock
let configLoadedAt = 0

/**
 * Request the connection settings and publish them to the live bindings.
 * Rejects with the same errors the blocking load produced. With the room
 * connection's id, the server can see that this page has joined and add its
 * relay servers.
 * @param {string} [socketId]
 */
async function loadConfig(socketId) {
  const configController = new AbortController()
  const configTimer = setTimeout(() => {
    configController.abort()
  }, CONFIG_REQUEST_TIMEOUT_MS)
  try {
    const configResponse = await fetch('/config', {
      signal: configController.signal,
      ...(socketId === undefined
        ? {}
        : { headers: { 'X-Pinto-Socket': socketId } })
    })
    if (!configResponse.ok) {
      throw Error(
        `Connection settings could not be loaded (${String(configResponse.status)}).`
      )
    }
    const configJson = /** @type {unknown} */ (await configResponse.json())
    config =
      /** @type {{ iceServers: RTCIceServer[], relayAfterJoin?: boolean }} */ (
        configJson
      )
    JOIN_RETRY_DELAY_MS = configTiming(configJson, 'joinRetryMs', 2_000)
    REQUEST_TIMEOUT_MS = configTiming(configJson, 'requestTimeoutMs', 5_000)
    TRANSPORT_RETRY_DELAY_MS = configTiming(
      configJson,
      'transportRetryDelayMs',
      1_000
    )
    TRANSPORT_RETRY_DELAY_MAX_MS = configTiming(
      configJson,
      'transportRetryDelayMaxMs',
      5_000
    )
    // A call that never reaches a working connection ends visibly after this.
    PENDING_CALL_TIMEOUT_MS = configTiming(
      configJson,
      'pendingCallTimeoutMs',
      30_000
    )
    CONFIG_REFRESH_MS = configTiming(configJson, 'configRefreshMs', 900_000)
    configLoadedAt = performance.now()
  } catch (error) {
    // Only this controller's own timeout is relabeled; every other failure
    // (HTTP status, bad JSON, network) keeps its original error.
    if (configController.signal.aborted) {
      throw Error(
        'Connection settings could not be loaded (no answer within 10 seconds).',
        { cause: error }
      )
    }
    throw error
  } finally {
    clearTimeout(configTimer)
  }
}

/** @type {Promise<void> | undefined} */
let refreshPromise

/**
 * Settles once the connection settings are fresh enough for a new call: one
 * shared refetch once they are CONFIG_REFRESH_MS old, or once the page has
 * joined while its settings still wait for relays, and nothing otherwise. A
 * failed refetch keeps the current settings, so a call placed while the
 * server cannot be reached still starts with the last good answer.
 * @param {string | undefined} socketId the room connection's id, if open
 * @returns {Promise<void>}
 */
export function refreshConfig(socketId) {
  const relayWaiting = config.relayAfterJoin === true && socketId !== undefined
  if (!relayWaiting && performance.now() - configLoadedAt < CONFIG_REFRESH_MS) {
    return Promise.resolve()
  }
  refreshPromise ??= loadConfig(socketId)
    .catch((/** @type {unknown} */ error) => {
      console.error('Connection settings could not be refreshed', error)
    })
    .finally(() => {
      refreshPromise = undefined
    })
  return refreshPromise
}

/** Settles when the live bindings hold the server's answer, or rejects. */
export const configPromise = loadConfig()
