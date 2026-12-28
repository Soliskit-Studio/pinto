// Runs a default-port check in a private network namespace of its own: its
// own loopback, its own 80 and 443. Nothing outside the run can hold those
// ports, and nothing the run starts can keep them, because every process
// left in the namespace is killed before the run returns.
//
// The namespace comes from an unprivileged user namespace where the system
// allows one, else from non-interactive sudo: root creates the namespace,
// brings up its loopback, opens its low ports to unprivileged binds, and
// execs straight back to this user with no capabilities and no_new_privs.
// Only those fixed system commands run as root; the check and everything it
// starts run as this user, in this process group, so the first-failure
// wrapper's group cleanup still reaches them.
//
// With PINTO_PORT_ISOLATION=required (CI) a run that cannot get a private
// namespace fails as infrastructure. Otherwise, with neither provider, the
// check runs on the host's ports, as these tests did locally before.
//
// Infrastructure failures carry a PINTO-INFRA: prefix. The first-failure
// reporter blocks a run on them; they are never a verdict on the code.
import { spawn, spawnSync } from 'node:child_process'
import { readdirSync, readlinkSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'

/** Loopback starts down in a fresh network namespace; bring it up. */
const LO_UP = `/usr/bin/python3 -I -c "import socket,fcntl,struct; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); ifr=struct.pack('16sH14s',b'lo',0,b''); res=fcntl.ioctl(s,0x8913,ifr); flags=struct.unpack('16sH14s',res)[1]; fcntl.ioctl(s,0x8914,struct.pack('16sH14s',b'lo',flags|1,b''))"`
const ANNOUNCE = 'echo "PINTO-NETNS $(/usr/bin/readlink /proc/self/ns/net)" >&2'
const ownNetns = readlinkSync('/proc/self/ns/net')

/** @param {string} message */
export const infraFailure = (message) => new Error(`PINTO-INFRA: ${message}`)

/** @type {'userns' | 'sudo' | 'host' | undefined} */
let provider
function namespaceProvider() {
  if (provider) return provider
  if (
    spawnSync('/usr/bin/unshare', ['-Urn', '/usr/bin/true'], {
      stdio: 'ignore'
    }).status === 0
  )
    provider = 'userns'
  else if (
    spawnSync(
      '/usr/bin/sudo',
      ['-n', '--', '/usr/bin/unshare', '--net', '--', '/usr/bin/true'],
      {
        stdio: 'ignore'
      }
    ).status === 0
  )
    provider = 'sudo'
  else if (process.env.PINTO_PORT_ISOLATION === 'required')
    throw infraFailure(
      'no private network namespace: unprivileged user namespaces and non-interactive sudo are both unavailable'
    )
  else provider = 'host'
  // Shows in the test log which route a run took
  console.error(`Default-port namespace: ${provider}`)
  return provider
}

/**
 * @param {string[]} argv
 * @returns {[string, string[]]}
 */
function wrapped(argv) {
  const [command = '', ...args] = argv
  switch (namespaceProvider()) {
    case 'userns':
      return [
        '/usr/bin/unshare',
        [
          '-Urn',
          '/usr/bin/sh',
          '-c',
          `${LO_UP} && ${ANNOUNCE} && exec "$@"`,
          'sh',
          ...argv
        ]
      ]
    case 'sudo':
      return [
        '/usr/bin/sudo',
        [
          '-n',
          '--preserve-env=HOME,PORT,TWILIO_ACCOUNT_SID,TWILIO_AUTH_TOKEN,NODE_OPTIONS,NODE_V8_COVERAGE,PINTO_MEASURE,PINTO_MEASURE_DIR,PINTO_MEASURE_AFTER_ACTION,PLAYWRIGHT_BROWSERS_PATH,__STRYKER_ACTIVE_MUTANT__',
          '--',
          '/usr/bin/unshare',
          '--net',
          '--',
          '/usr/bin/sh',
          '-c',
          `${LO_UP} && echo 0 > /proc/sys/net/ipv4/ip_unprivileged_port_start && ${ANNOUNCE} && ` +
            'u=$1 g=$2 p=$3 && shift 3 && exec /usr/bin/setpriv --reuid="$u" --regid="$g" --init-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- /usr/bin/env PATH="$p" "$@"',
          'sh',
          String(process.getuid?.()),
          String(process.getgid?.()),
          process.env.PATH ?? '/usr/bin:/bin',
          ...argv
        ]
      ]
    case 'host':
      return [command, args]
  }
}

/**
 * The pids this user can see in network namespace `netns`.
 * @param {string} netns
 */
function membersOf(netns) {
  /** @type {number[]} */
  const pids = []
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue
    try {
      if (readlinkSync(`/proc/${entry}/ns/net`) === netns) pids.push(+entry)
    } catch {
      // exited, or not this user's to read
    }
  }
  return pids
}

/** @param {number[]} pids */
function killAll(pids) {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // already gone
    }
  }
}

/**
 * Kills whatever is still in `netns` until nothing is; returns how many
 * processes it had to kill.
 * @param {string} netns
 */
async function emptyNamespace(netns) {
  const killed = new Set()
  for (let pass = 0; ; pass++) {
    const members = membersOf(netns)
    if (members.length === 0) return killed.size
    if (pass === 40)
      throw infraFailure(
        `${String(members.length)} process(es) outlived SIGKILL in a check's namespace`
      )
    for (const pid of members) killed.add(pid)
    killAll(members)
    await sleep(50)
  }
}

/**
 * Where a namespaced child ran, from the line its launcher printed first.
 * @param {string} stderr
 * @param {number | null} status
 * @param {string | null} signal
 */
function namespaceOf(stderr, status, signal) {
  if (provider === 'host') return undefined
  const netns = /^PINTO-NETNS (net:\[\d+\])$/m.exec(stderr)?.[1]
  if (netns === undefined)
    throw infraFailure(
      `the private network namespace did not start (status ${String(status)}, signal ${String(signal)})`
    )
  if (netns === ownNetns)
    throw infraFailure(
      'a check ran in the test process’s own network namespace'
    )
  return netns
}

/**
 * Runs `argv` to completion in a private network namespace (see above) and
 * returns once it has exited and nothing it started is left. Past
 * `timeoutMs` it is sent SIGTERM, and five seconds later everything in its
 * namespace is killed.
 * @param {string[]} argv
 * @param {{ cwd: string, timeoutMs: number }} options
 */
export async function runIsolated(argv, { cwd, timeoutMs }) {
  const [command, args] = wrapped(argv)
  const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (/** @type {string} */ data) => {
    stdout += data
  })
  child.stderr.setEncoding('utf8').on('data', (/** @type {string} */ data) => {
    stderr += data
  })
  /** @type {NodeJS.Timeout | undefined} */
  let sweep
  const timer = setTimeout(() => {
    child.kill('SIGTERM')
    sweep = setTimeout(() => {
      const netns = /^PINTO-NETNS (net:\[\d+\])$/m.exec(stderr)?.[1]
      // The timeout path must never sweep the test runner's own namespace.
      if (provider !== 'host' && netns !== undefined && netns !== ownNetns)
        killAll(membersOf(netns))
      child.kill('SIGKILL')
    }, 5_000)
  }, timeoutMs)
  /** @type {Promise<[number | null, NodeJS.Signals | null]>} */
  const finished = new Promise((resolve, reject) => {
    child.once('error', () => {
      reject(infraFailure('could not start the check process'))
    })
    child.once('close', (code, closeSignal) => {
      resolve([code, closeSignal])
    })
  })
  const [status, signal] = await finished.finally(() => {
    clearTimeout(timer)
    clearTimeout(sweep)
  })
  const netns = namespaceOf(stderr, status, signal)
  const swept = netns === undefined ? 0 : await emptyNamespace(netns)
  return { status, signal, output: `${stdout}\n${stderr}`, swept }
}

/**
 * Starts `argv` in a private network namespace and hands back the child;
 * `settle` must run after it exits, to check where it ran and empty it.
 * @param {string[]} argv
 * @param {import('node:child_process').SpawnOptionsWithStdioTuple<'pipe', 'pipe', 'pipe'>} options
 */
export function spawnIsolated(argv, options) {
  const [command, args] = wrapped(argv)
  const child = spawn(command, args, options)
  return {
    child,
    /**
     * @param {string} stderr everything the child wrote to stderr
     */
    settle: async (stderr) => {
      const netns = namespaceOf(stderr, child.exitCode, child.signalCode)
      if (netns !== undefined) await emptyNamespace(netns)
    }
  }
}
