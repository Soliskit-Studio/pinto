import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { Express } from 'express'
import {
  crashAssets,
  releasePattern,
  versionedAssets
} from '../public/diagnostic-contract.js'

/** Serve only the first-party room scripts under their actual release. */
export function diagnosticAssets(
  app: Express,
  publicDir: string,
  release: string | undefined
): string | undefined {
  if (!release || !releasePattern.test(release)) return undefined
  const prefix = `${versionedAssets}${release}`
  // Exact routes never serve a different release under an old address.
  for (const asset of crashAssets) {
    app.get(`${prefix}/${asset}`, (_request, response) => {
      response.sendFile(asset, { root: publicDir })
    })
  }
  return readFileSync(path.join(publicDir, 'room.html'), 'utf8')
    .replace('src="/page-error.js"', `src="${prefix}/page-error.js"`)
    .replace('src="/room.js"', `src="${prefix}/room.js"`)
}
