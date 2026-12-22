// Only these first-party asset names may leave the browser in a crash report.
export const crashAssets = [
  'diagnostic-contract.js',
  'element.js',
  'ordinal.js',
  'page-error.js',
  'room-admission.js',
  'room-call.js',
  'room-calls.js',
  'room-config.js',
  'room-crash.js',
  'room-diagnostics.js',
  'room-elements.js',
  'room-errors.js',
  'room-media.js',
  'room-pairing.js',
  'room-render.js',
  'room-state.js',
  'room.js'
]
export const crashClasses = [
  'Error',
  'TypeError',
  'ReferenceError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'AggregateError',
  'AbortError',
  'InvalidStateError',
  'NotAllowedError',
  'NotFoundError',
  'NotReadableError',
  'NotSupportedError',
  'OperationError',
  'other'
]
export const releasePattern = /^[a-f0-9]{40}$/
export const versionedAssets = '/pinto-release/'
export const maxCrashFrames = 3
