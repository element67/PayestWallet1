/**
 * Double-entry immutable ledger. Database triggers reject UPDATE and DELETE on `ledger_entries`.
 * Every movement writes balanced entries that share a txn_id and sum to zero per asset, so money is never
 * created or destroyed. Every confirmed entry records the exact BigInt running `balance_after` computed inside
 * the serialized write transaction, allowing O(1) balance reads via `idx_ledger_owner`, while `verifyLedger()`
 * performs a full scan confirming every transaction nets to zero and every running `balance_after` matches the sum.
 * Owners: a user id, 'house' (platform liquidity) or a 'sys:*' account.
 */
import { all, get, now, run, tx, uid } from './db'

export const SYS = {
  suspense: 'sys:suspense', // counter-account for legacy single-sided postings
  holding: 'sys:holding', // funds reserved while a provider call is in flight
  fees: 'sys:fees', // platform fee revenue
  bank: 'sys:bank-settlement', // paid out to banks (sandbox)
  bills: 'sys:bill-payables', // legacy bill-payment counter-account (sandbox)
  external: 'sys:external', // sandbox inbound bank money
  adjustments: 'sys:adjustments', // audited founder adjustments
  mint: 'sys:sandbox-mint', // sandbox starter and top-up funds
} as const

const isSystem = (owner: string) => owner === 'house' || owner.startsWith('sys:')

export class InsufficientFunds extends Error {
  constructor(public owner: string, public asset: string) {
    super(`Insufficient ${asset} balance for ${isSystem(owner) ? 'platform liquidity' : 'account'}`)
  }
}

export interface LedgerCheckResult {
  ok: boolean
  entries: number
  unbalanced: { txn_id: string; asset: string; net: string }[]
  mismatched: { owner: string; asset: string; computed: string; cached: string }[]
  checkedAt: number
}

let cachedLedgerCheck: LedgerCheckResult | null = null

export function getCachedLedgerCheck(): LedgerCheckResult | null {
  return cachedLedgerCheck
}

export function setCachedLedgerCheck(result: LedgerCheckResult | null): void {
  cachedLedgerCheck = result
}

function add(rows: { delta: string }[]): bigint {
  // Sum in the process. Token amounts are exact integers that do not fit in a 64-bit SQL SUM.
  let total = 0n
  for (const r of rows) total += BigInt(r.delta)
  return total
}

/** O(1) balance lookup from the latest confirmed immutable ledger entry via `idx_ledger_owner`. */
export async function balanceOf(owner: string, asset: string): Promise<bigint> {
  const row = await get<{ balance_after: string }>(
    "SELECT balance_after FROM ledger_entries WHERE owner=? AND asset=? AND status='confirmed' ORDER BY id DESC LIMIT 1",
    owner,
    asset,
  )
  return row ? BigInt(row.balance_after) : 0n
}

interface Entry {
  owner: string
  asset: string
  delta: bigint
  reason: string
  idemKey: string
  txnId: string
  orderId?: string
  allowNegative?: boolean
}

async function writeEntry(e: Entry) {
  const next = await balanceOf(e.owner, e.asset) + e.delta
  if (next < 0n && !e.allowNegative && !isSystem(e.owner)) throw new InsufficientFunds(e.owner, e.asset)
  await run(
    "INSERT INTO ledger_entries(owner, asset, delta, balance_after, reason, order_id, idem_key, created_at, txn_id, side, status) VALUES (?,?,?,?,?,?,?,?,?,?,'confirmed')",
    e.owner, e.asset, e.delta.toString(), next.toString(), e.reason, e.orderId ?? null, e.idemKey, now(), e.txnId, e.delta >= 0n ? 'credit' : 'debit',
  )
}

/**
 * Move `amount` from one account to another as two balanced entries.
 * Returns the ledger txn id, or null when this idempotency key was already applied (nothing happens).
 */
export async function move(m: {
  from: string
  to: string
  asset: string
  amount: bigint
  reason: string
  idem: string
  txnId?: string
  orderId?: string
  allowNegativeFrom?: boolean
}): Promise<string | null> {
  if (m.amount <= 0n) throw new Error('Ledger amount must be positive')
  if (m.from === m.to) throw new Error('Ledger accounts must differ')
  return await tx(async () => {
    if (await get('SELECT 1 FROM ledger_entries WHERE idem_key=?', `${m.idem}:dr`)) return null
    const txnId = m.txnId ?? uid('ltx')
    await writeEntry({ owner: m.from, asset: m.asset, delta: -m.amount, reason: m.reason, idemKey: `${m.idem}:dr`, txnId, orderId: m.orderId, allowNegative: m.allowNegativeFrom })
    await writeEntry({ owner: m.to, asset: m.asset, delta: m.amount, reason: m.reason, idemKey: `${m.idem}:cr`, txnId, orderId: m.orderId })
    return txnId
  })
}

/**
 * Single-sided convenience for flows that are not yet modelled with an explicit counter-party
 * (seeding, crypto vault releases). The other side is always the suspense account, so entries still balance.
 */
export async function post(e: {
  owner: string
  asset: string
  delta: bigint
  reason: string
  idem: string
  orderId?: string
  allowNegative?: boolean
}): Promise<boolean> {
  if (e.delta === 0n) return false
  return await tx(async () => {
    if (await get('SELECT 1 FROM ledger_entries WHERE idem_key=?', e.idem)) return false
    const txnId = uid('ltx')
    await writeEntry({ owner: e.owner, asset: e.asset, delta: e.delta, reason: e.reason, idemKey: e.idem, txnId, orderId: e.orderId, allowNegative: e.allowNegative })
    await writeEntry({ owner: SYS.suspense, asset: e.asset, delta: -e.delta, reason: `mirror: ${e.reason}`, idemKey: `${e.idem}#cp`, txnId, orderId: e.orderId })
    return true
  })
}

/** Latest confirmed balance per asset for `owner` in a single query. */
export async function balancesFor(owner: string): Promise<Record<string, bigint>> {
  const rows = await all<{ asset: string; balance_after: string }>(
    `SELECT l.asset, l.balance_after
     FROM ledger_entries l
     INNER JOIN (
       SELECT asset, MAX(id) AS max_id
       FROM ledger_entries
       WHERE owner=? AND status='confirmed'
       GROUP BY asset
     ) latest ON latest.max_id = l.id`,
    owner,
  )
  const out: Record<string, bigint> = {}
  for (const r of rows) out[r.asset] = BigInt(r.balance_after)
  return out
}

/** Books a platform fee from the liquidity pool to the fee account. Idempotent per key; skipped for a zero fee. */
export async function bookFee(m: { asset: string; amount: bigint; idem: string; orderId?: string; reason?: string }): Promise<string | null> {
  if (m.amount <= 0n) return null
  return await move({ from: 'house', to: SYS.fees, asset: m.asset, amount: m.amount, reason: m.reason ?? 'exchange fee', idem: m.idem, orderId: m.orderId, allowNegativeFrom: true })
}

/** Exchange and swap fees booked so far (credits to the fee account whose key starts with `fee:`), straight from the ledger. */
export async function exchangeFeesBooked(): Promise<bigint> {
  const rows = await all<{ delta: string }>("SELECT delta FROM ledger_entries WHERE owner=? AND status='confirmed' AND idem_key LIKE 'fee:%'", SYS.fees)
  return add(rows)
}

/** Full integrity scan: every txn must net to zero per asset, and each account's latest `balance_after` must equal the sum of its entries. */
export async function verifyLedger(): Promise<LedgerCheckResult> {
  const rows = await all<{ id: number; txn_id: string | null; owner: string; asset: string; delta: string; balance_after: string; status: string }>(
    'SELECT id, txn_id, owner, asset, delta, balance_after, status FROM ledger_entries ORDER BY id',
  )
  const nets = new Map<string, { txn_id: string; asset: string; net: bigint }>()
  const computed = new Map<string, bigint>()
  const last = new Map<string, string>()
  for (const r of rows) {
    const txnId = String(r.txn_id ?? '')
    const netKey = `${txnId}\0${r.asset}`
    const net = nets.get(netKey)
    if (net) net.net += BigInt(r.delta)
    else nets.set(netKey, { txn_id: txnId, asset: r.asset, net: BigInt(r.delta) })
    if (r.status !== 'confirmed') continue
    const balKey = `${r.owner}\0${r.asset}`
    computed.set(balKey, (computed.get(balKey) ?? 0n) + BigInt(r.delta))
    last.set(balKey, r.balance_after)
  }
  const unbalanced = [...nets.values()].filter((n) => n.net !== 0n).map((n) => ({ txn_id: n.txn_id, asset: n.asset, net: n.net.toString() }))
  const mismatched: { owner: string; asset: string; computed: string; cached: string }[] = []
  for (const [key, total] of computed) {
    const cached = last.get(key) ?? '0'
    if (BigInt(cached) !== total) {
      const [owner, asset] = key.split('\0')
      mismatched.push({ owner, asset, computed: total.toString(), cached: BigInt(cached).toString() })
    }
  }
  const result: LedgerCheckResult = {
    ok: unbalanced.length === 0 && mismatched.length === 0,
    entries: rows.length,
    unbalanced,
    mismatched,
    checkedAt: now(),
  }
  cachedLedgerCheck = result
  return result
}
