// Loaded with --import into a server that the relay tests start. It answers
// the server's Twilio token request with a fixed relay, so the tests never
// reach Twilio, and prints one line per request so a test can count them.
const realFetch = globalThis.fetch

/**
 * @param {string | URL | Request} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
globalThis.fetch = (url, init) => {
  const address = url instanceof Request ? url.url : String(url)
  if (!address.startsWith('https://api.twilio.com/')) {
    return realFetch(url, init)
  }
  console.log('Twilio token requested')
  return Promise.resolve(
    Response.json({
      ttl: '3600',
      ice_servers: [
        {
          urls: 'turn:relay.invalid:3478',
          username: 'relay-user',
          credential: 'relay-secret'
        }
      ]
    })
  )
}
