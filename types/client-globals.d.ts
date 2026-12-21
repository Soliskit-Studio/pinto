// Globals set by the scripts room.html loads before room.js
declare const io: typeof import('socket.io-client').io

interface Window {
  /** Sends an error the page shows to the server log; page-error.js sets it */
  pintoReportError?: (
    kind: string,
    details?: {
      type?: string | undefined
      camera?: boolean
      microphone?: boolean
      joined?: boolean
    }
  ) => Promise<void>
}
