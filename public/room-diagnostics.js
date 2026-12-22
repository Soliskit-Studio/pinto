// A page sends each known error code at most once. Never send display text.
const seen = new Set()
/** @type {Promise<boolean> | undefined} */
let enabled

const request = {
  credentials: 'omit',
  referrerPolicy: 'no-referrer',
  cache: 'no-store'
}

function categories() {
  const ua = navigator.userAgent
  const browser = /Edg(?:A|iOS)?\//.test(ua)
    ? 'edge'
    : /(?:Firefox|FxiOS)\//.test(ua)
      ? 'firefox'
      : /(?:Chrome|Chromium|CriOS)\//.test(ua)
        ? 'chrome'
        : /Safari\//.test(ua)
          ? 'safari'
          : 'other'
  const device =
    /iPad/.test(ua) ||
    (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ||
    (/Android/.test(ua) && !/Mobile/.test(ua))
      ? 'tablet'
      : /iPhone|iPod|Mobile/.test(ua)
        ? 'phone'
        : 'computer'
  return { browser, device }
}

/**
 * @param {string} code A fixed, non-identifying error code.
 * @param {{ cameraOn?: boolean, muted?: boolean, joined?: boolean }} [flags]
 * @param {ReturnType<typeof import('./room-crash.js').describeCrash>} [crash]
 */
export async function reportDiagnostic(code, flags = {}, crash) {
  // Keep the one page-error report for a failure with a known source.
  if (code === 'page-error' && !crash) return
  if (seen.has(code)) return
  seen.add(code)
  try {
    enabled ??= fetch(
      '/diagnostics',
      /** @type {RequestInit} */ (request)
    ).then(
      (response) => response.status === 204,
      () => false
    )
    if (!(await enabled)) return
    await fetch('/diagnostics', {
      .../** @type {RequestInit} */ (request),
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, ...categories(), ...flags, crash }),
      keepalive: true
    })
  } catch {
    // Reporting never participates in call control or interrupts the page.
  }
}
