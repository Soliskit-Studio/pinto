import {
  crashAssets,
  crashClasses,
  maxCrashFrames,
  releasePattern
} from '../public/diagnostic-contract.js'

type Frame = { asset: string; line: number; column: number }
export type CrashReport =
  | { kind: 'asset'; release: string; asset: string }
  | {
      kind: 'exception' | 'rejection'
      release: string
      errorClass: string
      frames: Frame[]
    }

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function only(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key))
}

function coordinate(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 1_000_000
  )
}

function readFrame(value: unknown): Frame | undefined {
  if (!object(value) || !only(value, ['asset', 'line', 'column'])) return
  const { asset, line, column } = value
  if (
    typeof asset !== 'string' ||
    !crashAssets.includes(asset) ||
    !coordinate(line) ||
    !coordinate(column)
  )
    return
  return { asset, line, column }
}

export function readCrash(value: unknown): CrashReport | undefined {
  if (!object(value)) return
  const { kind, release } = value
  if (typeof release !== 'string' || !releasePattern.test(release)) return
  if (kind === 'asset') {
    const { asset } = value
    if (
      !only(value, ['kind', 'release', 'asset']) ||
      typeof asset !== 'string' ||
      !crashAssets.includes(asset)
    )
      return
    return { kind, release, asset }
  }
  if (kind !== 'exception' && kind !== 'rejection') return
  if (!only(value, ['kind', 'release', 'errorClass', 'frames'])) return
  const { errorClass, frames } = value
  if (
    typeof errorClass !== 'string' ||
    !crashClasses.includes(errorClass) ||
    !Array.isArray(frames) ||
    frames.length === 0 ||
    frames.length > maxCrashFrames
  )
    return
  const result: Frame[] = []
  for (const frame of frames) {
    const safe = readFrame(frame)
    if (!safe) return
    result.push(safe)
  }
  return { kind, release, errorClass, frames: result }
}

export function crashGroup(report: CrashReport): string {
  if (report.kind === 'asset') return `${report.release}:asset:${report.asset}`
  const { asset, line } = report.frames[0]
  return `${report.release}:${report.kind}:${report.errorClass}:${asset}:${String(line)}`
}
