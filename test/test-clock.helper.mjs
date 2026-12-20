// Loaded with --import into a server that a relay test starts. When
// PINTO_TEST_CLOCK_FILE names a file, the server's performance.now() reads
// its milliseconds from that file, so the test can move the clock without
// waiting. Without the variable, the clock is left alone.
import { readFileSync } from 'node:fs'

const clockFile = process.env.PINTO_TEST_CLOCK_FILE
if (clockFile !== undefined) {
  performance.now = () => Number(readFileSync(clockFile, 'utf8'))
}
