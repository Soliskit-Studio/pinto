// Prototype v2: fd 3 protocol = READY handshake, then FIRST-FAIL <json name>,
// or INFRA <json message> when the failing test blamed its own infrastructure
// (an error whose message, or cause's, starts with PINTO-INFRA:): that is
// not a verdict on the code, so the wrapper blocks the run instead.
// Fatal semantics unchanged from the reviewed v1 (todo/skip top-level fields,
// presence-based, {failing:true} fatal on Node 26.13.0). Yields nothing but
// one empty chunk; silent when fd 3 is closed.
import { writeSync } from 'node:fs'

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
 * Drops the location of the checkout and of any other absolute path, so the
 * public job log never gains the runner's file layout.
 * @param {string} text
 */
const withoutPaths = (text) =>
  text
    .replaceAll(`file://${process.cwd()}/`, '')
    .replaceAll(`${process.cwd()}/`, '')
    .replace(/file:\/\/[^\s'")]*/g, '<path>')
    .replace(/(?<![\w.:/<>-])(?:\/[\w.@+~-]+){2,}\/?/g, '<path>')

/**
 * The first stack frame inside the checkout, relative to it.
 * @param {string} stack
 */
const location = (stack) => {
  for (const line of stack.split('\n')) {
    if (!line.trimStart().startsWith('at ') || line.includes('node_modules'))
      continue
    const found = /[^\s()'"]+:\d+:\d+/.exec(withoutPaths(line))
    if (found && !/^(?:node|<path>)/.test(found[0])) return found[0]
  }
  return undefined
}

/**
 * The wrapper stops the run on the first failure, before the spec reporter
 * prints why. Writes only the error messages along the cause chain and one
 * relative location to stderr, bounded: no other error field. This only adds
 * to the log: a failed write never changes the verdict.
 * @param {object} data
 */
const printFailure = (data) => {
  try {
    const name = 'name' in data ? String(data.name) : '(unnamed)'
    const details = 'details' in data ? data.details : undefined
    /** @type {unknown} */
    let error =
      typeof details === 'object' && details !== null && 'error' in details
        ? details.error
        : undefined
    /** @type {string[]} */
    const messages = []
    /** @type {string | undefined} */
    let at
    for (let depth = 0; depth < 4 && error !== undefined; depth++) {
      if (typeof error !== 'object' || error === null) {
        if (typeof error === 'string') messages.push(error)
        break
      }
      const message =
        'message' in error && typeof error.message === 'string'
          ? error.message
          : ''
      if (message && !messages.includes(message)) messages.push(message)
      if ('stack' in error && typeof error.stack === 'string')
        at = location(error.stack) ?? at
      error = 'cause' in error ? error.cause : undefined
    }
    const text = withoutPaths(
      [`first failing test: ${name}`, ...messages].join('\n')
    ).slice(0, 4000)
    writeSync(2, `${text}${at === undefined ? '' : `\nat ${at}`}\n`)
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
