// @ts-check
// The error box: one entry per kind of problem, so concurrent problems stay visible.
import { errorBox } from './room-elements.js'
import { reportDiagnostic } from './room-diagnostics.js'
import { state } from './room-state.js'

const diagnosticCodes = new Map([
  ['Browser not supported', 'unsupported-browser'],
  ['Call connection', 'call-connection'],
  ['Connection problem', 'connection-problem'],
  ['Camera and microphone', 'media'],
  ['Photo', 'photo'],
  ['Cannot join', 'cannot-join'],
  ['Room in use', 'room-in-use']
])

// One entry per kind of problem, so concurrent problems all stay visible
/** @type {Map<string, { heading: HTMLHeadingElement, message: HTMLParagraphElement }>} */
const errorEntries = new Map()

/**
 * @param {string} heading
 * @param {string} message
 * @param {string} key
 */
export function showError(heading, message, key = heading) {
  let entry = errorEntries.get(key)
  if (!entry) {
    const box = document.createElement('div')
    const headingElement = document.createElement('h2')
    const messageElement = document.createElement('p')
    box.append(headingElement, messageElement)
    errorBox.append(box)
    entry = { heading: headingElement, message: messageElement }
    errorEntries.set(key, entry)
  }
  entry.heading.textContent = heading
  entry.message.textContent = message
  errorBox.hidden = false
  const code = diagnosticCodes.get(heading)
  if (code)
    void reportDiagnostic(code, {
      cameraOn: state.cameraOn,
      muted: state.muted,
      joined: state.joined
    })
}

/** Clears only the warning whose cause has recovered. */
export function clearError(/** @type {string} */ key) {
  const entry = errorEntries.get(key)
  // Nothing shown under this key: leave the box as it is, since an error
  // from elsewhere may be showing in it
  if (!entry) return
  entry.heading.parentElement?.remove()
  errorEntries.delete(key)
  // The page error is not one of these entries, so count what the box holds
  errorBox.hidden = errorBox.childElementCount === 0
}
