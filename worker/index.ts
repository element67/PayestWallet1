/**
 * Background worker process (`bun run worker`). Takes a database lease before doing anything, so only one worker
 * ever runs the queue, monitors and agent, even if two are started by mistake. A second one waits and takes over
 * if the first stops or its lease expires.
 */
import { ensureDbReady, refreshWorkerLock, releaseWorkerLock, tryAcquireWorkerLock } from '../server/db'
import { startWorker } from './start'

await ensureDbReady()

const holder = `${process.pid}-${crypto.randomUUID()}`
let announced = false
for (;;) {
  if (await tryAcquireWorkerLock(holder)) break
  if (!announced) console.log('[worker] another worker holds the lock, waiting')
  announced = true
  await new Promise((r) => setTimeout(r, 5000))
}
const beat = setInterval(() => {
  void refreshWorkerLock(holder).then((ok) => {
    if (!ok) {
      console.error('[worker] lost the lease, exiting')
      process.exit(1)
    }
  })
}, 25_000)

await startWorker()
console.log('[worker] running: queue, chain monitors, transaction agent')

const stop = () => {
  clearInterval(beat)
  void releaseWorkerLock(holder).finally(() => process.exit(0))
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
