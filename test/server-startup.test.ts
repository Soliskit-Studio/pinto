import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { spawnIsolated } from './default-port-namespace.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))

/** Child exits itself when its stdin closes; coverage flushes on that exit. */
const exitWithParent =
  'data:text/javascript,process.stdin.on("end",()=>process.exit()).resume()'

interface Probe {
  output: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

/**
 * Runs src/index.ts with the given environment and extra --import hooks,
 * capturing its output. `isolated` runs it in a private network namespace
 * of its own (default-port-namespace.mjs), for the checks that bind the
 * real default port 443.
 */
function startProbe(
  env: NodeJS.ProcessEnv,
  imports: string[] = [],
  isolated = false
): Probe {
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    TWILIO_ACCOUNT_SID: '',
    TWILIO_AUTH_TOKEN: '',
    ...env
  }
  delete childEnv.NODE_TEST_CONTEXT
  const argv = [
    process.execPath,
    ...imports.flatMap((i) => ['--import', i]),
    'src/index.ts'
  ]
  const options = {
    cwd: root,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe']
  }
  const { child, settle } = isolated
    ? spawnIsolated(argv, options)
    : {
        child: spawn(process.execPath, argv.slice(1), options),
        settle: () => Promise.resolve()
      }
  let output = ''
  child.stdout.setEncoding('utf8').on('data', (data: string) => {
    output += data
  })
  child.stderr.setEncoding('utf8').on('data', (data: string) => {
    output += data
  })
  const exited = new Promise<number | null>((resolve) =>
    child.on('exit', (code) => {
      resolve(code)
    })
  )
  return {
    output: () => output,
    exited,
    async stop() {
      child.stdin.end()
      await exited
      await settle(output)
    }
  }
}

async function waitForOutput(probe: Probe, text: string): Promise<void> {
  const deadline = Date.now() + 15_000
  while (!probe.output().includes(text) && Date.now() < deadline) {
    await sleep(20)
  }
  assert.ok(
    probe.output().includes(text),
    `server never printed "${text}". Output:\n${probe.output()}`
  )
}

void test('PORT unset falls back to the default port 443', async () => {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.PORT
  const probe = startProbe(env, [exitWithParent], true)
  try {
    await waitForOutput(probe, 'Pinto listening on http://localhost:443')
    assert.match(
      probe.output(),
      /PORT is not set, using the default port 443\./
    )
  } finally {
    await probe.stop()
  }
})

void test('an empty PORT also falls back to the default port 443', async () => {
  const probe = startProbe({ PORT: '' }, [exitWithParent], true)
  try {
    await waitForOutput(probe, 'Pinto listening on http://localhost:443')
    assert.match(
      probe.output(),
      /PORT is not set, using the default port 443\./
    )
  } finally {
    await probe.stop()
  }
})

void test('a non-numeric PORT is refused with its own message', async () => {
  const probe = startProbe({ PORT: 'abc' })
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /PORT=abc is not a port number/)
})

void test('a PORT of zero is refused with its own message', async () => {
  const probe = startProbe({ PORT: '0' })
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /PORT=0 is not a port number/)
})

void test('a PORT above the range is refused with its own message', async () => {
  const probe = startProbe({ PORT: '70000' })
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /PORT=70000 is not a port number/)
})

void test('an occupied port is refused with its own message', async () => {
  const blocker = net.createServer()
  await new Promise<void>((resolve) => blocker.listen(0, '0.0.0.0', resolve))
  const { port } = blocker.address() as net.AddressInfo
  try {
    const probe = startProbe({ PORT: String(port) })
    assert.equal(await probe.exited, 1)
    assert.match(
      probe.output(),
      new RegExp(`port ${String(port)}: the port is already in use`)
    )
  } finally {
    await new Promise<void>((resolve) =>
      blocker.close(() => {
        resolve()
      })
    )
  }
})

void test('a port the server may not bind is refused with its own message', async () => {
  // Whether a low port really fails with EACCES depends on the runner
  // (user namespaces or privileged binds are not available everywhere), so
  // the hook raises the real errno-shaped error from listen itself. The
  // error handler in src sees the same object either way.
  const hook =
    'data:text/javascript,' +
    'import net from "node:net";' +
    'const real = net.Server.prototype.listen;' +
    'net.Server.prototype.listen = function (...args) {' +
    ' if (args[0] === 443) {' +
    '  const e = new Error("listen EACCES: permission denied 0.0.0.0:443");' +
    '  e.code = "EACCES";' +
    '  process.nextTick(() => this.emit("error", e));' +
    '  return this };' +
    ' return real.apply(this, args) };'
  const probe = startProbe({ PORT: '443' }, [hook])
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /port 443: permission denied/)
})

void test('a listen failure with no message of its own crashes the server', async () => {
  // Exhaust the child's file descriptors exactly when it opens its listen
  // socket: a real EMFILE from listen, neither EACCES nor EADDRINUSE, so
  // the error handler's rethrow path runs. The hook closes its descriptors
  // after the crash so the coverage write at exit still has one.
  const hook =
    'data:text/javascript,' +
    'import fs from "node:fs"; import net from "node:net";' +
    'const fds=[]; const real = net.Server.prototype.listen;' +
    'net.Server.prototype.listen = function (...args) {' +
    ' try { for (;;) fds.push(fs.openSync("/dev/null","r")) } catch {}' +
    ' return real.apply(this, args) };' +
    'process.on("uncaughtException",(e)=>{' +
    ' console.error("LISTEN-FAIL:"+e.code);' +
    ' for (const fd of fds) try { fs.closeSync(fd) } catch {}' +
    ' process.exit(1) });'
  const probe = startProbe({ PORT: '18883' }, [hook])
  assert.equal(await probe.exited, 1)
  assert.match(probe.output(), /LISTEN-FAIL:EMFILE/)
})
