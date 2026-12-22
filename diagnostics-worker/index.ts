import { timingSafeEqual } from 'node:crypto'
import { crashGroup } from '../src/crash-report.ts'
import { readDiagnostic } from '../src/diagnostic-report.ts'

type DiagnosticDatabase = {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): { run(): Promise<unknown> }
  }
}

type Environment = { REPORTS: DiagnosticDatabase; REPORT_SECRET: string }

function matchesSecret(value: string | null, secret: string): boolean {
  if (!/^[\w-]{43}$/.test(secret) || value === null) return false
  const supplied = Buffer.from(value)
  const expected = Buffer.from(`Bearer ${secret}`)
  return (
    supplied.length === expected.length && timingSafeEqual(supplied, expected)
  )
}

export default {
  async fetch(request: Request, env: Environment): Promise<Response> {
    if (
      request.method !== 'POST' ||
      new URL(request.url).pathname !== '/reports'
    )
      return new Response(null, { status: 404 })
    if (!matchesSecret(request.headers.get('authorization'), env.REPORT_SECRET))
      return new Response(null, { status: 401 })
    const size = Number(request.headers.get('content-length'))
    if (!Number.isInteger(size) || size < 1 || size > 512)
      return new Response(null, { status: 400 })
    try {
      const report = readDiagnostic(await request.json())
      if (!report) return new Response(null, { status: 400 })
      const flag = (value?: boolean) =>
        value === undefined ? null : Number(value)
      await env.REPORTS.prepare(
        'INSERT INTO reports (code, browser, device, camera, muted, joined, crash, crash_group) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(
          report.code,
          report.browser,
          report.device,
          flag(report.cameraOn),
          flag(report.muted),
          flag(report.joined),
          report.crash ? JSON.stringify(report.crash) : null,
          report.crash ? crashGroup(report.crash) : null
        )
        .run()
      return new Response(null, { status: 204 })
    } catch {
      return new Response(null, { status: 503 })
    }
  }
}
