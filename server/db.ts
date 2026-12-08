/**
 * Turso persistence (remote libSQL). Connects lazily with TURSO_DATABASE_URL and TURSO_AUTH_TOKEN (server side only).
 *
 * Every helper is async and performs zero top-level network I/O on import.
 * Inside `tx(...)` the helpers automatically use that transaction, so code reads the same inside and outside a transaction.
 * Writes (`run`, `tx`, and `get`/`all` queries that mutate via RETURNING) serialize through the single-writer queue;
 * pure reads (`SELECT`) run directly against the client pool without waiting on writes.
 * Never `await` a network call (an RPC, a provider) inside `tx(...)`: it would hold that transaction open.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createClient, type Client, type InArgs, type ResultSet } from '@libsql/client'
import { DEFAULT_SETTINGS } from './config'
import { applyMigrations } from './migrate'

const g = globalThis as unknown as { __payestDb?: Client }

function connect(): Client {
  if (g.__payestDb) return g.__payestDb
  const url = process.env.TURSO_DATABASE_URL
  if (!url) throw new Error('TURSO_DATABASE_URL is not set. Use the libsql URL from `turso db show --url` and TURSO_AUTH_TOKEN from `turso db tokens create` (server side only).')
  if (/^postgres(ql)?:/i.test(url)) throw new Error('TURSO_DATABASE_URL must be a Turso libsql URL (libsql://….turso.io), not a Postgres connection string.')
  g.__payestDb = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined })
  return g.__payestDb
}

type Param = string | number | bigint | boolean | null | undefined
type Executor = { query(sql: string, args?: InArgs): Promise<ResultSet> }

const base: Executor = {
  query: (sql, args) => {
    const c = connect()
    return c.execute(args && (args as unknown[]).length ? { sql, args } : sql)
  },
}
const store = new AsyncLocalStorage<Executor>()

let ready = false
let migrated = false
let initPromise: Promise<void> | null = null
let migratePromise: Promise<void> | null = null
let lastAppliedMigrations: string[] = []

async function configureFilePragmas(client: Client): Promise<void> {
  if (!process.env.TURSO_DATABASE_URL?.startsWith('file:')) return
  await client.execute('PRAGMA journal_mode = WAL')
  await client.execute('PRAGMA foreign_keys = ON')
  await client.execute('PRAGMA busy_timeout = 5000')
}

async function seedDefaultSettings(client: Client): Promise<void> {
  const defaults = Object.entries(DEFAULT_SETTINGS)
  if (defaults.length === 0) return
  await client.execute({
    sql: `INSERT OR IGNORE INTO settings(key, value) VALUES ${defaults.map(() => '(?, ?)').join(', ')}`,
    args: defaults.flat(),
  })
}

/**
 * Initializes the database connection once (deduplicated promise).
 * When `migrate` is true (default), applies SQL migrations in `db/migrations`, ensures `process_locks` exists,
 * and seeds `DEFAULT_SETTINGS` with `INSERT OR IGNORE`.
 */
export async function initDb(opts?: { migrate?: boolean }): Promise<void> {
  const shouldMigrate = opts?.migrate ?? true
  if (shouldMigrate) {
    if (migrated) return
    if (migratePromise) return migratePromise
    migratePromise = (async () => {
      try {
        const client = connect()
        await configureFilePragmas(client)
        lastAppliedMigrations = await applyMigrations(client)
        await client.execute(`CREATE TABLE IF NOT EXISTS process_locks (
          name TEXT PRIMARY KEY,
          holder TEXT NOT NULL DEFAULT '',
          expires_at INTEGER NOT NULL DEFAULT 0
        )`)
        await seedDefaultSettings(client)
        settingsCache = null
        migrated = true
        ready = true
      } catch (err) {
        migratePromise = null
        throw err
      }
    })()
    return migratePromise
  }

  if (ready) return
  if (migratePromise) return migratePromise
  if (initPromise) return initPromise
  initPromise = (async () => {
    try {
      const client = connect()
      await configureFilePragmas(client)
      ready = true
    } catch (err) {
      initPromise = null
      throw err
    }
  })()
  return initPromise
}

/**
 * Automatically calls `initDb({ migrate: true })` for local `file:` URLs or when `AUTO_MIGRATE=true`.
 * Otherwise marks the client ready immediately so production cold starts skip migration round trips.
 */
export async function ensureDbReady(): Promise<void> {
  if (ready) return
  const auto = Boolean(process.env.TURSO_DATABASE_URL?.startsWith('file:')) || process.env.AUTO_MIGRATE === 'true'
  if (auto) {
    await initDb({ migrate: true })
    return
  }
  ready = true
}

/** Returns migration filenames applied during the most recent `initDb({ migrate: true })` call. */
export function getLastAppliedMigrations(): readonly string[] {
  return lastAppliedMigrations
}

/** One database writer in this process. A second write waits, matching the single-writer lock. */
let writeTail: Promise<void> = Promise.resolve()
function isBusy(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes('SQLITE_BUSY') || msg.includes('SQLITE_LOCKED') || msg.includes('database is locked')
}
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const runNext = writeTail.then(fn, fn)
  writeTail = runNext.then(() => {}, () => {})
  return runNext
}
async function retryBusy<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (err) {
      if (!isBusy(err) || i >= 19) throw err
      await new Promise((r) => setTimeout(r, 25 * (i + 1)))
    }
  }
}

/** Settings read cache (see setting()). Declared early because write helpers clear it. */
const SETTINGS_TTL_MS = 3_000
let settingsCache: { at: number; map: Map<string, string> } | null = null
let savepointSeq = 0

const MUTATING_SQL = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i
const arg = (p: Param) => (p === undefined ? null : typeof p === 'bigint' ? p.toString() : p)

function cell(v: unknown): unknown {
  if (typeof v !== 'bigint') return v
  return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(v) : v.toString()
}

function rowsOf<T>(rs: ResultSet): T[] {
  return rs.rows.map((row) => {
    const out: Record<string, unknown> = {}
    for (let i = 0; i < rs.columns.length; i++) out[rs.columns[i]] = cell(row[i])
    return out as T
  })
}

async function exec(text: string, params: Param[], mode: 'read' | 'write'): Promise<ResultSet> {
  if (!ready) await ensureDbReady()
  const args = params.map(arg)
  const q = store.getStore()
  if (q) return q.query(text, args)
  if (mode === 'write' || MUTATING_SQL.test(text)) {
    const r = await exclusive(() => retryBusy(() => base.query(text, args)))
    if (/\bsettings\b/i.test(text)) settingsCache = null
    return r
  }
  return retryBusy(() => base.query(text, args))
}

export async function all<T = Record<string, unknown>>(text: string, ...p: Param[]): Promise<T[]> {
  return rowsOf<T>(await exec(text, p, 'read'))
}
export async function get<T = Record<string, unknown>>(text: string, ...p: Param[]): Promise<T | null> {
  const rows = rowsOf<T>(await exec(text, p, 'read'))
  return rows[0] ?? null
}
export async function run(text: string, ...p: Param[]): Promise<{ changes: number }> {
  const r = await exec(text, p, 'write')
  if (/\bsettings\b/i.test(text)) settingsCache = null
  return { changes: r.rowsAffected }
}

async function withSavepoint<T>(execu: Executor, fn: () => Promise<T>): Promise<T> {
  const name = `sp_${++savepointSeq}`
  await execu.query(`SAVEPOINT ${name}`)
  try {
    const result = await store.run(execu, fn)
    await execu.query(`RELEASE SAVEPOINT ${name}`)
    return result
  } catch (err) {
    try { await execu.query(`ROLLBACK TO SAVEPOINT ${name}`) } catch { /* the transaction is already closed */ }
    try { await execu.query(`RELEASE SAVEPOINT ${name}`) } catch { /* released by the rollback */ }
    throw err
  }
}

async function runTx<T>(fn: () => Promise<T>): Promise<T> {
  if (!ready) await ensureDbReady()
  const txn = await connect().transaction('write')
  const execu: Executor = { query: (sql, args) => txn.execute(args && (args as unknown[]).length ? { sql, args } : sql) }
  let committed = false
  try {
    const result = await store.run(execu, fn)
    await txn.commit()
    committed = true
    return result
  } finally {
    if (!committed) await txn.rollback().catch(() => {})
  }
}

/** Run `fn` in one transaction. Nested calls become savepoints. A thrown error rolls everything back. */
export async function tx<T>(fn: () => Promise<T>): Promise<T> {
  const cur = store.getStore()
  if (cur) return withSavepoint(cur, fn)
  if (!ready) await ensureDbReady()
  return exclusive(() => retryBusy(() => runTx(fn)))
}

export async function closeDb(): Promise<void> {
  if (g.__payestDb) {
    g.__payestDb.close()
    g.__payestDb = undefined
  }
  ready = false
  migrated = false
  initPromise = null
  migratePromise = null
  lastAppliedMigrations = []
  settingsCache = null
}

const WORKER_LOCK = 'worker'
const WORKER_LEASE_MS = 60_000

/** One background worker at a time. The lease expires if that process dies, so another can take over. */
export async function tryAcquireWorkerLock(holder: string): Promise<boolean> {
  const at = Date.now()
  await run("INSERT OR IGNORE INTO process_locks(name, holder, expires_at) VALUES (?, '', 0)", WORKER_LOCK)
  const r = await run(
    "UPDATE process_locks SET holder=?, expires_at=? WHERE name=? AND (holder=? OR holder='' OR expires_at < ?)",
    holder, at + WORKER_LEASE_MS, WORKER_LOCK, holder, at,
  )
  return r.changes === 1
}

export async function refreshWorkerLock(holder: string): Promise<boolean> {
  const r = await run('UPDATE process_locks SET expires_at=? WHERE name=? AND holder=?', Date.now() + WORKER_LEASE_MS, WORKER_LOCK, holder)
  return r.changes === 1
}

export async function releaseWorkerLock(holder: string): Promise<void> {
  await run("UPDATE process_locks SET holder='', expires_at=0 WHERE name=? AND holder=?", WORKER_LOCK, holder)
}

export const now = (): number => Date.now()
export const uid = (prefix: string): string => `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 20)}`

/** All settings in one query, kept for a few seconds. Any write to the settings table in this process clears it. */
export async function setting(key: string): Promise<string> {
  // Inside a transaction, read the database directly so the transaction sees its own writes.
  if (store.getStore()) return (await get<{ value: string }>('SELECT value FROM settings WHERE key=?', key))?.value ?? DEFAULT_SETTINGS[key] ?? ''
  if (!settingsCache || Date.now() - settingsCache.at > SETTINGS_TTL_MS) {
    const rows = await all<{ key: string; value: string }>('SELECT key, value FROM settings')
    settingsCache = { at: Date.now(), map: new Map(rows.map((r) => [r.key, r.value])) }
  }
  return settingsCache.map.get(key) ?? DEFAULT_SETTINGS[key] ?? ''
}
export const settingNum = async (key: string): Promise<number> => Number(await setting(key))
export const settingBig = async (key: string): Promise<bigint> => BigInt((await setting(key)) || '0')

export async function audit(actorId: string | null, action: string, target: string, before?: unknown, after?: unknown): Promise<void> {
  await run(
    'INSERT INTO audit_logs(at, actor_id, action, target, before, after) VALUES (?,?,?,?,?,?)',
    now(), actorId, action, target, before === undefined ? null : JSON.stringify(before), after === undefined ? null : JSON.stringify(after),
  )
}

export async function alert(
  severity: 'info' | 'warning' | 'critical',
  kind: string,
  title: string,
  detail = '',
  userId?: string,
  orderId?: string,
): Promise<void> {
  await run('INSERT INTO alerts(at, severity, kind, title, detail, user_id, order_id) VALUES (?,?,?,?,?,?,?)', now(), severity, kind, title, detail, userId ?? null, orderId ?? null)
}

export async function notify(userId: string, kind: string, title: string, body: string): Promise<void> {
  await run('INSERT INTO notifications(user_id, at, kind, title, body) VALUES (?,?,?,?,?)', userId, now(), kind, title, body)
}

export async function orderEvent(orderId: string, kind: string, detail = ''): Promise<void> {
  await run('INSERT INTO order_events(order_id, at, kind, detail) VALUES (?,?,?,?)', orderId, now(), kind, detail)
}
