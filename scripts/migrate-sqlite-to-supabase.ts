/**
 * Copies an existing local SQLite file into the Turso database (TURSO_DATABASE_URL).
 *
 *   bun scripts/migrate-sqlite-to-supabase.ts --dry-run      # do everything, then roll back
 *   bun scripts/migrate-sqlite-to-supabase.ts                # copy for real
 *   bun scripts/migrate-sqlite-to-supabase.ts --file path/to/fintech.db
 *
 * The SQLite file is opened read-only and never changed. The copy is idempotent (rows that already exist are skipped, ids
 * and ledger idempotency keys are kept), runs in one transaction, and ends by checking row counts and every account's
 * ledger balance on both sides. If anything differs, nothing is saved.
 */
import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { createClient, type InValue } from '@libsql/client'
import { applyMigrations } from '../server/migrate'

const args = process.argv.slice(2)
const dry = args.includes('--dry-run')
const file = args.includes('--file') ? args[args.indexOf('--file') + 1] : process.env.SQLITE_PATH || 'data/fintech.db'
const url = process.env.TURSO_DATABASE_URL
if (!url) throw new Error('TURSO_DATABASE_URL is not set. Use the libsql URL from `turso db show --url`.')
if (!existsSync(file)) throw new Error(`SQLite file not found: ${file}`)

// Parents before children, so foreign keys hold at every step.
const ORDER = [
  'users', 'user_identities', 'settings', 'assets', 'tokens', 'token_networks', 'sessions', 'user_settings', 'user_profiles', 'naira_wallets', 'wallets', 'wallet_addresses',
  'wallet_balances', 'wallet_tokens', 'wallet_cursors', 'wallet_txs', 'ledger_entries', 'quotes', 'orders', 'order_events', 'chain_txs',
  'bank_accounts', 'payments', 'withdrawals', 'webhook_events', 'jobs', 'agent_decisions', 'alerts', 'notifications', 'audit_logs', 'transactions',
  'crypto_ops', 'beneficiaries', 'p2p_orders', 'provider_callbacks', 'devices', 'monitor_state', 'trade_ops', 'payout_holds', 'counterparties',
]

const quote = (id: string) => `"${id.replace(/"/g, '""')}"`
const asText = (v: unknown): string => {
  if (typeof v === 'string') return v
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v)
  if (v instanceof Uint8Array) return Buffer.from(v).toString('utf8')
  return ''
}
const cell = (v: unknown): InValue => {
  if (v === undefined || v === null) return null
  if (typeof v === 'bigint') return v.toString()
  if (typeof v === 'number' || typeof v === 'string') return v
  if (typeof v === 'boolean') return v ? 1 : 0
  if (v instanceof Uint8Array) return Buffer.from(v).toString('utf8')
  return JSON.stringify(v)
}

const client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined })
const lite = new Database(file, { readonly: true })
const check = lite.query('PRAGMA quick_check').get() as { quick_check: string } | null
if (check?.quick_check !== 'ok') throw new Error(`The SQLite file failed its integrity check (${check?.quick_check}). Not copying it.`)

await applyMigrations(client)

const liteTables = new Set((lite.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map((r) => r.name))
const unknown = [...liteTables].filter((t) => !ORDER.includes(t) && t !== 'ledger')
if (unknown.length) console.warn(`Skipping SQLite tables with no Turso counterpart: ${unknown.join(', ')}`)

class Abort extends Error {}
const summary: string[] = []
const txn = await client.transaction('write')
let committed = false
try {
  for (const table of ORDER) {
    if (!liteTables.has(table)) continue
    const info = await txn.execute(`PRAGMA table_info(${quote(table)})`)
    const destCols = new Set(info.rows.map((r) => asText(r.name)))
    const rows = lite.query(`SELECT * FROM ${quote(table)}`).all() as Record<string, unknown>[]
    if (!rows.length) { summary.push(`${table}: 0`); continue }
    const cols = Object.keys(rows[0]).filter((c) => destCols.has(c))
    const dropped = Object.keys(rows[0]).filter((c) => !destCols.has(c))
    if (dropped.length) console.warn(`${table}: ignoring columns with no Turso counterpart: ${dropped.join(', ')}`)
    const colSql = cols.map(quote).join(', ')
    for (let i = 0; i < rows.length; i += 100) {
      const chunk = rows.slice(i, i + 100)
      const values = chunk.map(() => `(${cols.map(() => '?').join(', ')})`).join(', ')
      const args = chunk.flatMap((r) => cols.map((c) => cell(r[c])))
      await txn.execute({ sql: `INSERT INTO ${quote(table)} (${colSql}) VALUES ${values} ON CONFLICT DO NOTHING`, args })
    }
    const [{ c }] = (await txn.execute(`SELECT COUNT(*) AS c FROM ${quote(table)}`)).rows
    const remoteCount = Number(c ?? 0)
    if (remoteCount < rows.length) throw new Abort(`${table}: SQLite has ${rows.length} rows but Turso has only ${remoteCount}`)
    summary.push(`${table}: ${rows.length} copied, ${remoteCount} in Turso`)
  }

  if (liteTables.has('ledger_entries')) {
    const mine = new Map<string, bigint>()
    for (const r of lite.query("SELECT owner, asset, delta FROM ledger_entries WHERE COALESCE(status,'confirmed')='confirmed'").all() as { owner: string; asset: string; delta: string }[]) {
      const k = `${r.owner}\0${r.asset}`
      mine.set(k, (mine.get(k) ?? 0n) + BigInt(r.delta))
    }
    const theirs = new Map<string, bigint>()
    const remote = await txn.execute("SELECT owner, asset, delta FROM ledger_entries WHERE status='confirmed'")
    for (const r of remote.rows) {
      const k = `${asText(r.owner)}\0${asText(r.asset)}`
      theirs.set(k, (theirs.get(k) ?? 0n) + BigInt(asText(r.delta)))
    }
    for (const [k, v] of mine) if ((theirs.get(k) ?? 0n) !== v) throw new Abort(`Ledger balance differs for ${k.replace('\0', '/')}: SQLite ${v}, Turso ${theirs.get(k) ?? 0n}`)
    summary.push(`ledger: ${mine.size} account balances match exactly`)
  }
  if (dry) throw new Abort('dry-run')
  await txn.commit()
  committed = true
} catch (e) {
  if (!committed) await txn.rollback().catch(() => {})
  if (!(e instanceof Abort)) throw e
  if (e.message !== 'dry-run') {
    console.error(`Nothing was saved. ${e.message}`)
    process.exitCode = 1
  }
}
console.log(summary.join('\n'))
console.log(dry ? '\nDry run finished. Everything above was rolled back.' : process.exitCode ? '' : '\nDone. The SQLite file was not changed.')
client.close()
lite.close()
