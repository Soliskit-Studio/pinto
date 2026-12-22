import { readCrash, type CrashReport } from './crash-report.ts'

export const ERROR_CODES = [
  'page-error',
  'unsupported-browser',
  'call-connection',
  'connection-problem',
  'media',
  'photo',
  'cannot-join',
  'room-in-use'
] as const
export const BROWSERS = [
  'edge',
  'firefox',
  'chrome',
  'safari',
  'other'
] as const
export const DEVICES = ['phone', 'tablet', 'computer'] as const

export type DiagnosticReport = {
  code: (typeof ERROR_CODES)[number]
  browser: (typeof BROWSERS)[number]
  device: (typeof DEVICES)[number]
  cameraOn?: boolean
  muted?: boolean
  joined?: boolean
  crash?: CrashReport
}

export function readDiagnostic(input: unknown): DiagnosticReport | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input))
    return undefined
  const data = input as Record<string, unknown>
  const { code, browser, device, cameraOn, muted, joined, crash } = data
  if (
    Object.keys(data).some(
      (key) =>
        ![
          'code',
          'browser',
          'device',
          'cameraOn',
          'muted',
          'joined',
          'crash'
        ].includes(key)
    ) ||
    !ERROR_CODES.some((value) => value === code) ||
    !BROWSERS.some((value) => value === browser) ||
    !DEVICES.some((value) => value === device) ||
    [cameraOn, muted, joined].some(
      (value) => value !== undefined && typeof value !== 'boolean'
    )
  )
    return undefined
  const detail = crash === undefined ? undefined : readCrash(crash)
  if (crash !== undefined && (code !== 'page-error' || detail === undefined))
    return undefined
  return {
    code: code as DiagnosticReport['code'],
    browser: browser as DiagnosticReport['browser'],
    device: device as DiagnosticReport['device'],
    ...(typeof cameraOn === 'boolean' ? { cameraOn } : {}),
    ...(typeof muted === 'boolean' ? { muted } : {}),
    ...(typeof joined === 'boolean' ? { joined } : {}),
    ...(detail === undefined ? {} : { crash: detail })
  }
}
