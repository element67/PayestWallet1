/**
 * Staff monitoring for the separate admin dashboard: system health (cached ledger integrity, job queue, chain monitors) and
 * onchain activity (exchange swaps including Uniswap and bridge transfers signed from app wallets). Read-only: nothing here moves money.
 */
import { all, get, now, setting } from './db'
import { route } from './http'
import { getCachedLedgerCheck } from './ledger'
import { scrub } from './rpc'
import { providerStatus, tradeMode } from './trade/config'

const DAY = 86_400_000
const num = (v: unknown) => Number(v ?? 0)

route('GET', '/api/admin/system', 'support', async () => {
  const t0 = Date.now()
  await get('SELECT 1')
  const dbMs = Date.now() - t0
  const [entriesRow, queueRows, oldest, failed, monitors, paused, instantPayouts, vaultArc, vaultSol, vaultBtc] = await Promise.all([
    get<{ c: number }>('SELECT COUNT(*) c FROM ledger_entries'),
    all<{ status: string; c: number }>('SELECT status, COUNT(*) c FROM jobs GROUP BY status'),
    get<{ run_at: number }>("SELECT MIN(run_at) run_at FROM jobs WHERE status='queued'"),
    all<{ id: number; kind: string; attempts: number; last_error: string | null; created_at: number }>(
      "SELECT id, kind, attempts, last_error, created_at FROM jobs WHERE status='failed' ORDER BY id DESC LIMIT 10",
    ),
    all<{ chain: string; status: string; last_block: number | null; head_block: number | null; last_poll_at: number | null; poll_ms: number | null; error: string | null; mode: string }>(
      'SELECT * FROM monitor_state ORDER BY chain',
    ),
    setting('platform_paused'),
    setting('instant_payouts_enabled'),
    setting('vault_address_arc'),
    setting('vault_address_solana'),
    setting('vault_address_bitcoin'),
  ])
  const cached = getCachedLedgerCheck()
  const t = now()
  return {
    checkedAt: t,
    db: { ok: true, latencyMs: dbMs },
    uptimeSec: Math.round(process.uptime()),
    platform: {
      paused: paused === 'true',
      instantPayouts: instantPayouts === 'true',
      vaults: {
        arc: Boolean(vaultArc.trim()),
        solana: Boolean(vaultSol.trim()),
        bitcoin: Boolean(vaultBtc.trim()),
      },
    },
    entriesCount: num(entriesRow?.c),
    ledger: cached
      ? { ok: cached.ok, entries: cached.entries, unbalanced: cached.unbalanced.length, mismatched: cached.mismatched.length, checkedAt: cached.checkedAt }
      : null,
    queue: {
      counts: Object.fromEntries(queueRows.map((r) => [r.status, num(r.c)])),
      oldestQueuedAgeMs: oldest?.run_at ? Math.max(0, t - num(oldest.run_at)) : 0,
      failed: failed.map((j) => ({ id: j.id, kind: j.kind, attempts: j.attempts, error: j.last_error ? scrub(j.last_error) : null, createdAt: num(j.created_at) })),
    },
    monitors: monitors.map((m) => ({
      chain: m.chain, status: m.status, mode: m.mode, lastBlock: m.last_block === null ? null : num(m.last_block), headBlock: m.head_block === null ? null : num(m.head_block),
      lastPollAt: m.last_poll_at === null ? null : num(m.last_poll_at), pollMs: m.poll_ms === null ? null : num(m.poll_ms), error: m.error ? scrub(m.error) : null,
      stale: m.last_poll_at !== null && t - num(m.last_poll_at) > Math.max(60_000, num(m.poll_ms) * 5),
    })),
  }
})

route('GET', '/api/admin/onchain', 'support', async () => {
  const since = now() - DAY
  const [ops, stats, mode] = await Promise.all([
    all<Record<string, unknown>>(
      `SELECT o.id, o.kind, o.provider, o.mode, o.from_chain, o.to_chain, o.token_in, o.token_out, o.amount_in, o.amount_out, o.status, o.error, o.steps, o.tx_hashes, o.created_at, u.email, u.name
         FROM trade_ops o LEFT JOIN users u ON u.id=o.user_id ORDER BY o.created_at DESC LIMIT 100`,
    ),
    all<{ kind: string; provider: string; status: string; c: number }>('SELECT kind, provider, status, COUNT(*) c FROM trade_ops WHERE created_at>? GROUP BY kind, provider, status', since),
    tradeMode(),
  ])
  const list = <T,>(v: unknown, fallback: T): T => { try { return JSON.parse(String(v)) as T } catch { return fallback } }
  return {
    mode,
    providers: providerStatus(),
    last24h: stats.map((r) => ({ kind: r.kind, provider: r.provider, status: r.status, count: num(r.c) })),
    ops: ops.map((o) => ({
      id: o.id,
      email: (o.email as string | null) ?? (o.name as string | null) ?? null,
      kind: o.kind,
      provider: o.provider,
      mode: o.mode,
      from: o.from_chain,
      to: o.to_chain,
      tokenIn: o.token_in,
      tokenOut: o.token_out,
      amountIn: o.amount_in,
      amountOut: o.amount_out ?? null,
      status: o.status,
      error: o.error ? scrub(o.error) : null,
      steps: list<{ name: string; state: string }[]>(o.steps, []).map((s) => `${s.name}:${s.state}`),
      hashes: list<string[]>(o.tx_hashes, []),
      createdAt: num(o.created_at),
    })),
  }
})
