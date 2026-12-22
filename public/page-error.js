// Reports page-level failures even when room.js never runs: every
// failure a person can hit names its cause instead of leaving Join
// disabled without a word. Capture phase catches resource load errors.
;(() => {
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
  /**
   * @param {string} message
   * @param {'exception'|'rejection'|'asset'} kind
   * @param {unknown} reason
   * @param {string} [source]
   * @param {number} [line]
   * @param {number} [column]
   */
  const showPageError = (
    message,
    kind,
    reason,
    source = '',
    line = 0,
    column = 0
  ) => {
    const box = document.getElementById('error')
    if (!box) return
    if (!parts) {
      parts = createEntry()
      box.append(parts.entry)
    }
    parts.heading.textContent = 'Page error'
    parts.detail.textContent = message
    box.hidden = false
    void Promise.all([
      import('./room-diagnostics.js'),
      import('./room-crash.js')
    ])
      .then(([{ reportDiagnostic }, { describeCrash }]) =>
        reportDiagnostic(
          'page-error',
          {},
          describeCrash(kind, reason, source, line, column)
        )
      )
      .catch(() => undefined)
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
          `Part of the page did not load: ${new URL(target.src).pathname.replace(/^\/pinto-release\/[a-f0-9]{40}\//, '/')}`,
          'asset',
          undefined,
          target.src
        )
      } else if (event.message) {
        showPageError(
          `Pinto hit an error: ${event.message}`,
          'exception',
          event.error,
          event.filename,
          event.lineno,
          event.colno
        )
      }
    },
    true
  )
  window.addEventListener('unhandledrejection', (event) => {
    /** @type {unknown} */
    const reason = event.reason
    showPageError(
      `Pinto hit an error: ${reason instanceof Error ? reason.message : String(reason)}`,
      'rejection',
      reason
    )
  })
})()
