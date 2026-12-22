import express, { type ErrorRequestHandler } from 'express'
import { joinAllowance } from './connection-allowance.ts'
import { readDiagnostic, type DiagnosticReport } from './diagnostic-report.ts'

export function diagnosticSink(
  endpoint: string | undefined,
  secret: string | undefined,
  request = fetch
): ((report: DiagnosticReport) => Promise<void>) | undefined {
  if (!endpoint || !secret || !/^[\w-]{43}$/.test(secret)) return undefined
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    return undefined
  }
  if (
    url.protocol !== 'https:' ||
    !url.hostname.endsWith('.workers.dev') ||
    url.pathname !== '/reports' ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash
  )
    return undefined

  return async (report) => {
    try {
      await request(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${secret}`,
          'content-type': 'application/json'
        },
        body: JSON.stringify(report),
        redirect: 'error',
        signal: AbortSignal.timeout(1_500)
      })
    } catch {
      // A report that cannot be stored is dropped. Never copy it into logs.
    }
  }
}

export function diagnosticRoutes(
  sink: (report: DiagnosticReport) => Promise<void>,
  release?: string
) {
  const router = express.Router()
  const allow = joinAllowance(60, 3_600_000)
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  router.get('/', (_req, res) => {
    res.status(204).end()
  })
  router.post('/', express.json({ limit: '512b' }), (req, res) => {
    const report = readDiagnostic(req.body)
    if (!report || (report.crash && report.crash.release !== release)) {
      res.status(400).end()
      return
    }
    res.status(204).end()
    if (allow(performance.now())) void sink(report)
  })
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express marks error handlers by arity.
  const invalidBody: ErrorRequestHandler = (_error, _req, res, _next) => {
    res.status(400).end()
  }
  router.use(invalidBody)
  return router
}
