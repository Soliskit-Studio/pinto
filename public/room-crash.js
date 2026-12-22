import {
  crashAssets,
  crashClasses,
  maxCrashFrames,
  releasePattern,
  versionedAssets
} from './diagnostic-contract.js'

/**
 * @param {string} source
 * @returns {{ release: string, asset: string } | undefined}
 */
function parseAsset(source) {
  let url
  try {
    url = new URL(source)
  } catch {
    return undefined
  }
  if (
    url.origin !== location.origin ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !url.pathname.startsWith(versionedAssets)
  )
    return undefined
  const [release, asset, ...rest] = url.pathname
    .slice(versionedAssets.length)
    .split('/')
  if (
    rest.length ||
    !releasePattern.test(release) ||
    !crashAssets.includes(asset)
  )
    return undefined
  return { release, asset }
}

/** @param {number} value */
function coordinate(value) {
  return Number.isInteger(value) && value >= 1 && value <= 1_000_000
}

/** @param {string} source @param {number} line @param {number} column */
function position(source, line, column) {
  const asset = parseAsset(source)
  if (!asset || !coordinate(line) || !coordinate(column)) return undefined
  return { ...asset, line, column }
}

/** @param {unknown} reason */
function errorClass(reason) {
  const klass =
    reason instanceof Error || reason instanceof DOMException ? reason.name : ''
  return crashClasses.includes(klass) ? klass : 'other'
}

/** @param {unknown} reason */
function scrubStack(reason) {
  if (!(reason instanceof Error) || typeof reason.stack !== 'string') return []
  /** @type {NonNullable<ReturnType<typeof position>>[]} */
  const frames = []
  for (const line of reason.stack.slice(0, 12_000).split('\n')) {
    // V8 and WebKit/SpiderMonkey formats. Never retain the original line.
    const frame =
      /^\s*at (?:[^()]* \()?(https?:\/\/[^\s()]+):(\d+):(\d+)\)?$/.exec(line) ??
      /^[^@\s]*@(https?:\/\/[^\s]+):(\d+):(\d+)$/.exec(line)
    if (!frame) continue
    const point = position(frame[1], Number(frame[2]), Number(frame[3]))
    if (!point) continue
    if (frames.length && frames[0].release !== point.release) continue
    frames.push(point)
    if (frames.length === maxCrashFrames) break
  }
  return frames
}

/**
 * @param {'exception'|'rejection'|'asset'} kind
 * @param {unknown} reason
 * @param {string} source
 * @param {number} line
 * @param {number} column
 */
export function describeCrash(kind, reason, source, line, column) {
  if (kind === 'asset') {
    const asset = parseAsset(source)
    return asset && { kind, ...asset }
  }
  const exact = position(source, line, column)
  const frames = exact ? [exact] : scrubStack(reason)
  if (!frames.length) return undefined
  return {
    kind,
    release: frames[0].release,
    errorClass: errorClass(reason),
    frames: frames.map(({ asset, line, column }) => ({ asset, line, column }))
  }
}
