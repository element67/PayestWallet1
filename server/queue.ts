/** Durable job queue (SQLite / libSQL). Jobs are unique by key, retried with backoff, and dead-lettered with an alert. */
import { alert, all, now, run } from './db'

type Handler = (payload: Record<string, unknown>) => Promise<void> | void
const handlers = new Map<string, Handler>()
const MAX_ATTEMPTS = 5
const BASE_DELAY_MS = 1_500
const MAX_DELAY_MS = 15_000
const BACKOFF_FACTOR = 1.6

export const registerJob = (kind: string, h: Handler) => handlers.set(kind, h)

let started = false
let timer: ReturnType<typeof setTimeout> | null = null
let currentDelayMs = BASE_DELAY_MS

function scheduleNext(ms: number) {
  if (timer) clearTimeout(timer)
  if (!started) return
  timer = setTimeout(() => {
    void loop()
  }, Math.max(0, ms))
  timer.unref?.()
}

/** Wakes the in-process worker queue so newly enqueued jobs run immediately in dev/standalone mode. */
export function wakeQueue(inMs = 0) {
  if (!started) return
  currentDelayMs = BASE_DELAY_MS
  scheduleNext(inMs)
}

/** Enqueue once per unique key. Re-enqueueing an existing key is a no-op (idempotency). */
export async function enqueue(uniq: string, kind: string, payload: Record<string, unknown>, delayMs = 0) {
  await run('INSERT OR IGNORE INTO jobs(uniq, kind, payload, run_at, created_at) VALUES (?,?,?,?,?)', uniq, kind, JSON.stringify(payload), now() + delayMs, now())
  if (delayMs <= 0) wakeQueue(0)
  else if (started && delayMs < currentDelayMs) scheduleNext(delayMs)
}

/** Puts a dead-lettered job back in the queue (used once when a deposit finalizes after an earlier attempt gave up). */
export async function reviveDead(uniq: string) {
  await run("UPDATE jobs SET status='queued', attempts=0, run_at=? WHERE uniq=? AND status='dead'", now(), uniq)
  wakeQueue(0)
}

let busy = false
export async function tick(): Promise<number> {
  if (busy) return 0
  busy = true
  try {
    const due = await all<{ id: number; kind: string; payload: string; attempts: number }>(
      "SELECT id, kind, payload, attempts FROM jobs WHERE status='queued' AND run_at<=? ORDER BY run_at LIMIT 10",
      now(),
    )
    for (const job of due) {
      const h = handlers.get(job.kind)
      await run("UPDATE jobs SET status='running' WHERE id=?", job.id)
      try {
        if (!h) throw new Error(`No handler for ${job.kind}`)
        await h(JSON.parse(job.payload) as Record<string, unknown>)
        await run("UPDATE jobs SET status='done' WHERE id=?", job.id)
      } catch (err) {
        const attempts = job.attempts + 1
        const msg = err instanceof Error ? err.message : String(err)
        if (attempts >= MAX_ATTEMPTS) {
          await run("UPDATE jobs SET status='dead', attempts=?, last_error=? WHERE id=?", attempts, msg, job.id)
          await alert('critical', 'job_dead', `Job ${job.kind} failed permanently`, msg)
        } else {
          await run("UPDATE jobs SET status='queued', attempts=?, last_error=?, run_at=? WHERE id=?", attempts, msg, now() + 2 ** attempts * 1000, job.id)
        }
      }
    }
    return due.length
  } finally {
    busy = false
  }
}

async function loop() {
  timer = null
  if (!started) return
  let processed = 0
  try {
    processed = await tick()
  } catch (err) {
    console.error('[queue]', err)
  }
  if (!started) return
  currentDelayMs = processed >= 1 ? BASE_DELAY_MS : Math.min(MAX_DELAY_MS, Math.round(currentDelayMs * BACKOFF_FACTOR))
  scheduleNext(currentDelayMs)
}

export async function startQueue() {
  // Jobs interrupted by a restart are put back in the queue.
  await run("UPDATE jobs SET status='queued' WHERE status='running'")
  started = true
  currentDelayMs = BASE_DELAY_MS
  scheduleNext(0)
}

export function stopQueue() {
  started = false
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}
