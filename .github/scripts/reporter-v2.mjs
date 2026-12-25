// Prototype v2: fd 3 protocol = READY handshake, then FIRST-FAIL <json name>,
// or INFRA <json message> when the failing test blamed its own infrastructure
// (an error whose message, or cause's, starts with PINTO-INFRA:): that is
// not a verdict on the code, so the wrapper blocks the run instead.
// Fatal semantics unchanged from the reviewed v1 (todo/skip top-level fields,
// presence-based, {failing:true} fatal on Node 26.13.0). Yields nothing but
// one empty chunk; silent when fd 3 is closed.
import { writeSync } from 'node:fs'
import { inspect } from 'node:util'

/** @param {string} line */
const say = (line) => {
  try {
    writeSync(3, line)
    return true
  } catch {
    return false
  }
}

/**
 * The wrapper stops the run on the first failure, before the spec reporter
 * prints why. Writes the error and its causes to stderr, bounded. This only
 * adds to the log: a failed write never changes the verdict.
 * @param {object} data
 */
const printFailure = (data) => {
  try {
    const name = 'name' in data ? String(data.name) : '(unnamed)'
    const details = 'details' in data ? data.details : undefined
    const error =
      typeof details === 'object' && details !== null && 'error' in details
        ? details.error
        : undefined
    writeSync(
      2,
      `first failing test: ${name}\n${inspect(error, { depth: 4 }).slice(0, 8000)}\n`
    )
  } catch {
    // diagnostics only
  }
}

/**
 * The PINTO-INFRA: message a failure carries, if it carries one.
 * @param {object} data
 * @returns {string | undefined}
 */
const infraMessage = (data) => {
  /** @type {unknown} */
  let error =
    'details' in data && typeof data.details === 'object' && data.details !== null && 'error' in data.details
      ? data.details.error
      : undefined
  for (let depth = 0; depth < 3 && typeof error === 'object' && error !== null; depth++) {
    if ('message' in error && typeof error.message === 'string' && error.message.startsWith('PINTO-INFRA:')) {
      return error.message.slice(0, 500)
    }
    error = 'cause' in error ? error.cause : undefined
  }
  return undefined
}

/**
 * @param {AsyncIterable<unknown>} source
 * @returns {AsyncGenerator<string, void>}
 */
export default async function* firstFailReporter(source) {
  say('READY\n')
  for await (const event of source) {
    if (
      typeof event === 'object' &&
      event !== null &&
      'type' in event &&
      event.type === 'test:fail' &&
      'data' in event &&
      typeof event.data === 'object' &&
      event.data !== null
    ) {
      const data = event.data
      if (!('todo' in data && data.todo !== undefined) && !('skip' in data && data.skip !== undefined)) {
        printFailure(data)
        const infra = infraMessage(data)
        say(
          infra === undefined
            ? `FIRST-FAIL ${JSON.stringify('name' in data ? (data.name ?? null) : null)}\n`
            : `INFRA ${JSON.stringify(infra)}\n`
        )
        yield ''
        return
      }
    }
  }
}
