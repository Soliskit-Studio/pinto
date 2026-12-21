// Reports page-level failures even when room.js never runs: every
// failure a person can hit names its cause instead of leaving Join
// disabled without a word. Capture phase catches resource load errors.
;(() => {
  // Error types the server knows; any other cause is sent as "other"
  const REPORT_TYPES = new Set([
    'negotiation-failed',
    'AbortError',
    'NotAllowedError',
    'NotFoundError',
    'NotReadableError',
    'OverconstrainedError',
    'SecurityError'
  ])
  /** The browser, its major version, the system and the kind of device */
  const describeDevice = () => {
    const agent = navigator.userAgent
    const browsers = /** @type {const} */ ([
      ['Edge', /Edg(?:A|iOS)?\/([1-9]\d{0,2})\./],
      ['Firefox', /(?:Firefox|FxiOS)\/([1-9]\d{0,2})\./],
      ['Chrome', /(?:Chrome|CriOS)\/([1-9]\d{0,2})\./],
      ['Safari', /Version\/([1-9]\d{0,2})\..*Safari\//]
    ])
    let browser = 'Other'
    for (const [name, pattern] of browsers) {
      const version = pattern.exec(agent)?.[1]
      if (version) {
        browser = `${name} ${version}`
        break
      }
    }
    // iPadOS reports itself as a Mac, but a Mac has no touch screen
    const touchMac = agent.includes('Macintosh') && navigator.maxTouchPoints > 1
    const systems = /** @type {const} */ ([
      ['iOS', /iPhone|iPod/.test(agent)],
      ['iPadOS', agent.includes('iPad') || touchMac],
      ['Android', agent.includes('Android')],
      ['ChromeOS', agent.includes('CrOS')],
      ['macOS', agent.includes('Mac OS X')],
      ['Windows', agent.includes('Windows')],
      ['Linux', agent.includes('Linux')]
    ])
    const system = systems.find(([, matches]) => matches)?.[0] ?? 'Other'
    const device =
      system === 'iOS' || (system === 'Android' && agent.includes('Mobile'))
        ? 'phone'
        : system === 'iPadOS' || system === 'Android'
          ? 'tablet'
          : 'computer'
    return { browser, system, device }
  }
  // Each kind of error goes to the server log once per page, with only
  // fixed details: no room name, id or message text
  const reported = new Set()
  /**
   * @param {string} kind
   * @param {{ type?: string | undefined, camera?: boolean, microphone?: boolean, joined?: boolean }} [details]
   */
  const reportPageError = async (kind, details = {}) => {
    const type =
      details.type === undefined || REPORT_TYPES.has(details.type)
        ? details.type
        : 'other'
    const key = `${kind}:${String(type)}`
    if (reported.has(key)) return
    reported.add(key)
    try {
      await fetch('/report', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, ...details, type, ...describeDevice() }),
        keepalive: true
      })
    } catch {
      // A report that cannot be sent is dropped; the page still shows the error
    }
  }
  window.pintoReportError = reportPageError
  const createEntry = () => {
    const entry = document.createElement('div')
    entry.id = 'page-error'
    const heading = document.createElement('h2')
    const detail = document.createElement('p')
    entry.append(heading, detail)
    return { entry, heading, detail }
  }
  /** @type {ReturnType<typeof createEntry> | null} */
  let parts = null
  /** @param {string} message */
  const showPageError = (message) => {
    const box = document.getElementById('error')
    if (!box) return
    if (!parts) {
      parts = createEntry()
      box.append(parts.entry)
    }
    parts.heading.textContent = 'Page error'
    parts.detail.textContent = message
    box.hidden = false
    void reportPageError('Page error')
  }
  window.addEventListener(
    'error',
    (event) => {
      const target = event.target
      if (
        target !== window &&
        target !== null &&
        'src' in target &&
        typeof target.src === 'string' &&
        target.src !== ''
      ) {
        showPageError(
          `Part of the page did not load: ${new URL(target.src).pathname}`
        )
      } else if (event.message) {
        showPageError(`Pinto hit an error: ${event.message}`)
      }
    },
    true
  )
  window.addEventListener('unhandledrejection', (event) => {
    /** @type {unknown} */
    const reason = event.reason
    showPageError(
      `Pinto hit an error: ${reason instanceof Error ? reason.message : String(reason)}`
    )
  })
})()
