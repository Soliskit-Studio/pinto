// The room page reports each error it shows. A report holds only values
// from fixed lists, so no room name, id or message text reaches the log.
const KINDS = new Set<unknown>([
  'Call connection',
  'Connection problem',
  'Cannot join',
  'Camera and microphone',
  'Photo',
  'Room in use',
  'Browser not supported',
  'Page error'
])
const TYPES = new Set<unknown>([
  'negotiation-failed',
  'AbortError',
  'NotAllowedError',
  'NotFoundError',
  'NotReadableError',
  'OverconstrainedError',
  'SecurityError',
  'other'
])
const BROWSER = /^(?:(?:Chrome|Edge|Firefox|Safari) [1-9]\d{0,2}|Other)$/
const SYSTEMS = new Set<unknown>([
  'iOS',
  'iPadOS',
  'Android',
  'ChromeOS',
  'macOS',
  'Windows',
  'Linux',
  'Other'
])
const DEVICES = new Set<unknown>(['phone', 'tablet', 'computer'])
const FLAGS = new Set<unknown>(['camera', 'microphone', 'joined'])

/** The report as one line of JSON, or undefined when any field is unknown */
export function readErrorReport(body: unknown): string | undefined {
  // Any body that is not an object reads as one with no fields
  const { kind, type, browser, system, device, ...flags } = Object(
    body
  ) as Record<string, unknown>
  if (
    !KINDS.has(kind) ||
    (type !== undefined && !TYPES.has(type)) ||
    typeof browser !== 'string' ||
    !BROWSER.test(browser) ||
    !SYSTEMS.has(system) ||
    !DEVICES.has(device) ||
    !Object.entries(flags).every(
      ([name, value]) => FLAGS.has(name) && typeof value === 'boolean'
    )
  )
    return undefined
  // Fixed field order; JSON leaves out the fields the page did not send
  return JSON.stringify({
    kind,
    type,
    browser,
    system,
    device,
    camera: flags.camera,
    microphone: flags.microphone,
    joined: flags.joined
  })
}
