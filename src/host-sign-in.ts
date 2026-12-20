import { createHash, randomBytes } from 'node:crypto'
import type { Request, Response } from 'express'

// Host sign-in through Salutant, the email-code sign-in service. A host
// proves control of an address on Salutant's own page; Salutant sends the
// browser back with a short single-use code, which only redeems together
// with the secret this server left in that browser's cookie. Salutant's
// allowlist decides who may sign in. With sign-in set up, only a signed-in
// host can be the first one into an empty room; guests join rooms that
// have started without an account.

const START_COOKIE = 'pinto_sign_in'
const SESSION_COOKIE = 'pinto_host'
const START_LIFETIME_SECONDS = 30 * 60
const SESSION_LIFETIME_MS = 24 * 60 * 60 * 1000
const REDEEM_TIMEOUT_MS = 10_000

const NOT_SET_UP = 'Host sign-in is not set up on this server.'
const START_LOST =
  'This sign-in was opened in another browser or has expired. Sign in again.'
const NOT_COMPLETED = 'Sign-in could not be completed. Sign in again.'

export interface HostSignInSettings {
  salutantOrigin: string
  pintoOrigin: string
}

/**
 * Reads the sign-in settings. Neither setting means sign-in is off; one
 * without the other, or a value that is not an exact origin, is a setup
 * mistake the server reports before starting.
 */
export function readHostSignInSettings(
  env: NodeJS.ProcessEnv
): HostSignInSettings | string | undefined {
  const salutant = env.SALUTANT_ORIGIN ?? ''
  const pinto = env.PINTO_ORIGIN ?? ''
  if (salutant === '' && pinto === '') return undefined
  if (salutant === '' || pinto === '') {
    return 'Set both SALUTANT_ORIGIN and PINTO_ORIGIN, or unset both to turn host sign-in off.'
  }
  for (const [name, value] of [
    ['SALUTANT_ORIGIN', salutant],
    ['PINTO_ORIGIN', pinto]
  ]) {
    if (!isExactOrigin(value)) {
      return `${name} must be an exact origin, such as https://example.com, with no path.`
    }
  }
  return { salutantOrigin: salutant, pintoOrigin: pinto }
}

function isExactOrigin(value: string): boolean {
  try {
    return new URL(value).origin === value
  } catch {
    return false
  }
}

function readCookie(header: string | undefined, name: string) {
  for (const part of (header ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return rest.join('=')
  }
  return undefined
}

function sha256(value: string) {
  return createHash('sha256').update(value).digest('base64url')
}

export function createHostSignIn(
  settings: HostSignInSettings | undefined,
  now: () => number = Date.now
) {
  // Sessions live in memory, so a restart signs every host out. A sign-in
  // under a higher Salutant epoch drops every older session, and one under
  // a lower epoch is refused. Each session maps to when it expires.
  const sessions = new Map<string, number>()
  let currentEpoch: number | undefined

  function start(_req: Request, res: Response) {
    if (!settings) {
      res.status(404).type('text').send(NOT_SET_UP)
      return
    }
    const secret = randomBytes(32).toString('base64url')
    const page = new URL('/', settings.salutantOrigin)
    page.searchParams.set('app', settings.pintoOrigin)
    page.searchParams.set('state', sha256(secret))
    res.set(
      'Set-Cookie',
      `${START_COOKIE}=${secret}; Path=/auth/callback; Max-Age=${String(START_LIFETIME_SECONDS)}; Secure; HttpOnly; SameSite=Lax`
    )
    res.redirect(303, page.href)
  }

  async function redeem(
    salutantOrigin: string,
    code: string,
    verifier: string,
    appOrigin: string
  ): Promise<number | undefined> {
    try {
      const response = await fetch(new URL('/v1/redeem', salutantOrigin), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier, appOrigin }),
        signal: AbortSignal.timeout(REDEEM_TIMEOUT_MS)
      })
      if (!response.ok) return undefined
      const claims = (await response.json()) as Record<string, unknown> | null
      const epoch = claims?.epoch
      if (typeof claims?.sub !== 'string' || !Number.isInteger(epoch)) {
        return undefined
      }
      return epoch as number
    } catch {
      return undefined
    }
  }

  async function callback(req: Request, res: Response) {
    if (!settings) {
      res.status(404).type('text').send(NOT_SET_UP)
      return
    }
    const code = req.query.code
    const verifier = readCookie(req.headers.cookie, START_COOKIE)
    if (typeof code !== 'string' || code === '' || !verifier) {
      res.status(400).type('text').send(START_LOST)
      return
    }
    const epoch = await redeem(
      settings.salutantOrigin,
      code,
      verifier,
      settings.pintoOrigin
    )
    if (
      epoch === undefined ||
      (currentEpoch !== undefined && epoch < currentEpoch)
    ) {
      res.status(400).type('text').send(NOT_COMPLETED)
      return
    }
    if (currentEpoch === undefined || epoch > currentEpoch) {
      sessions.clear()
      currentEpoch = epoch
    }
    for (const [id, expiresAt] of sessions) {
      if (expiresAt <= now()) sessions.delete(id)
    }
    const sessionId = randomBytes(32).toString('base64url')
    sessions.set(sessionId, now() + SESSION_LIFETIME_MS)
    res.append(
      'Set-Cookie',
      `${START_COOKIE}=; Path=/auth/callback; Max-Age=0; Secure; HttpOnly; SameSite=Lax`
    )
    res.append(
      'Set-Cookie',
      `${SESSION_COOKIE}=${sessionId}; Path=/; Max-Age=${String(SESSION_LIFETIME_MS / 1000)}; Secure; HttpOnly; SameSite=Lax`
    )
    res.redirect(303, '/')
  }

  /** Whether a connection with these cookies may start an empty room */
  function mayStartRoom(cookieHeader: string | undefined) {
    if (!settings) return true
    const sessionId = readCookie(cookieHeader, SESSION_COOKIE)
    const expiresAt =
      sessionId === undefined ? undefined : sessions.get(sessionId)
    return expiresAt !== undefined && expiresAt > now()
  }

  return { start, callback, mayStartRoom }
}
