/** Staff and admin API routes with granular RBAC. Every change is validated and written to the audit log. */
import { ADDRESS_CHECK } from './vault'
import { z } from 'zod'
import { isAddress } from 'viem'
import { getAsset, listAssets } from './assets'
import { HttpError, ROLE_RANK, type Role } from './auth'
import { CONFIG } from './config'
import { all, audit, get, now, run, setting, tx, uid } from './db'
import { body, route } from './http'
import { balanceOf, post } from './ledger'
import { agentMetrics, adminOverview } from './metrics'
import { fromUnits, toUnits } from './money'
import { failOrder, getOrder, setStatus } from './orders'
import { enqueue } from './queue'
import { TELEGRAM_HOST_RE, emailAddr, httpsUrl } from './support'
import { assetView, orderView } from './views'
import type { OrderRow } from './orders'

route('GET', '/api/admin/overview', 'support', async () => await adminOverview())
route('GET', '/api/admin/agent', 'support', async () => await agentMetrics())

const dec = z.string().regex(/^\d+(\.\d{1,2})?$/, 'Use a number with up to 2 decimals')
const roleSchema = z.enum(['user', 'support', 'ops', 'admin', 'founder'])

function parsePage(url: URL, defaultLimit = 50, maxLimit = 200): { limit: number; offset: number } {
  const l = url.searchParams.get('limit')
  const o = url.searchParams.get('offset')
  const rawLimit = l !== null && l !== '' ? Number(l) : defaultLimit
  const rawOffset = o !== null && o !== '' ? Number(o) : 0
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), maxLimit) : defaultLimit
  const offset = Number.isFinite(rawOffset) ? Math.max(Math.trunc(rawOffset), 0) : 0
  return { limit, offset }
}

const likePattern = (q: string) => `%${q.replace(/[\\%_]/g, '\\$&').toLowerCase()}%`

async function putSetting(key: string, value: string) {
  await run('INSERT INTO settings(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
}

/* ---- settings ---- */
const SETTING_MAP = {
  feeBps: { key: 'fee_bps', schema: z.number().int().min(0).max(1000) },
  quoteTtlSec: { key: 'quote_ttl_sec', schema: z.number().int().min(15).max(300) },
  riskBlockScore: { key: 'risk_block_score', schema: z.number().int().min(10).max(100) },
  riskReviewScore: { key: 'risk_review_score', schema: z.number().int().min(5).max(100) },
  confirmationsRequired: { key: 'confirmations_required', schema: z.number().int().min(1).max(30) },
  orderExpiryMin: { key: 'order_expiry_min', schema: z.number().int().min(5).max(240) },
  instantPayoutsEnabled: { key: 'instant_payouts_enabled', schema: z.boolean() },
  platformPaused: { key: 'platform_paused', schema: z.boolean() },
  holdsEnabled: { key: 'holds_enabled', schema: z.boolean() },
  holdHoursTier2: { key: 'hold_hours_tier2', schema: z.number().int().min(1).max(168) },
  holdHoursDefault: { key: 'hold_hours_default', schema: z.number().int().min(1).max(168) },
} as const
const NGN_SETTINGS = { instantLimitNgn: 'instant_payout_limit_kobo', dailyLimitTier1Ngn: 'daily_limit_tier1_kobo', dailyLimitTier2Ngn: 'daily_limit_tier2_kobo', dailyWithdrawLimitNgn: 'daily_withdraw_limit_kobo', holdThresholdNgn: 'hold_threshold_kobo' } as const

async function readSettings() {
  const out: Record<string, unknown> = {}
  for (const [name, def] of Object.entries(SETTING_MAP)) {
    const v = await setting(def.key)
    out[name] = v === 'true' || v === 'false' ? v === 'true' : Number(v)
  }
  for (const [name, key] of Object.entries(NGN_SETTINGS)) out[name] = fromUnits(BigInt(await setting(key)), 2)
  out.vaultAddressArc = await setting('vault_address_arc')
  out.vaultAddressSolana = await setting('vault_address_solana')
  out.vaultAddressBitcoin = await setting('vault_address_bitcoin')
  out.supportAiUrl = await setting('support_ai_url')
  out.supportTelegramUrl = await setting('support_telegram_url')
  out.supportEmail = await setting('support_email')
  return out
}

route('GET', '/api/admin/settings', 'support', async () => ({ settings: await readSettings() }))

route('GET', '/api/admin/config', 'support', async () => ({
  exchange: await readSettings(),
  mode: {
    paymentMode: CONFIG.paymentMode,
    realMoney: CONFIG.realMoney,
    devPreview: CONFIG.devPreview,
    mainnetIntegrations: CONFIG.mainnetIntegrations,
  },
}))

route('PUT', '/api/admin/settings', 'admin', async (c) => {
  const schema = z.object({
    ...Object.fromEntries(Object.entries(SETTING_MAP).map(([k, d]) => [k, d.schema.optional()])),
    ...Object.fromEntries(Object.keys(NGN_SETTINGS).map((k) => [k, dec.optional()])),
    vaultAddressArc: z.string().max(50).optional(),
    vaultAddressSolana: z.string().max(60).optional(),
    vaultAddressBitcoin: z.string().max(100).optional(),
    supportAiUrl: z.string().max(300).optional(),
    supportTelegramUrl: z.string().max(300).optional(),
    supportEmail: z.string().max(200).optional(),
  })
  const b = body(c, schema) as Record<string, string | number | boolean | undefined>
  const before = await readSettings()
  for (const [name, val] of Object.entries(b)) {
    if (val === undefined) continue
    if (name === 'vaultAddressArc') {
      if (val !== '' && !isAddress(String(val))) throw new HttpError(400, 'Vault address is not a valid EVM address')
      await putSetting('vault_address_arc', String(val).toLowerCase())
    } else if (name === 'vaultAddressSolana' || name === 'vaultAddressBitcoin') {
      const family = name === 'vaultAddressSolana' ? 'solana' : 'bitcoin'
      if (val !== '' && !ADDRESS_CHECK[family](String(val).trim())) throw new HttpError(400, `That is not a valid ${family === 'solana' ? 'Solana' : 'Bitcoin'} address. Enter a public address, never a private key.`)
      await putSetting(family === 'solana' ? 'vault_address_solana' : 'vault_address_bitcoin', String(val).trim())
    } else if (name === 'supportAiUrl') {
      const trimmed = String(val).trim()
      if (trimmed !== '') {
        const clean = httpsUrl(trimmed)
        if (!clean) throw new HttpError(400, 'AI support URL must be a valid https:// address')
        await putSetting('support_ai_url', clean)
      } else {
        await putSetting('support_ai_url', '')
      }
    } else if (name === 'supportTelegramUrl') {
      const trimmed = String(val).trim()
      if (trimmed !== '') {
        const clean = httpsUrl(trimmed, TELEGRAM_HOST_RE)
        if (!clean) throw new HttpError(400, 'Telegram support URL must be a valid https://t.me/... address')
        await putSetting('support_telegram_url', clean)
      } else {
        await putSetting('support_telegram_url', '')
      }
    } else if (name === 'supportEmail') {
      const trimmed = String(val).trim()
      if (trimmed !== '') {
        const clean = emailAddr(trimmed)
        if (!clean) throw new HttpError(400, 'Support email must be a valid email address')
        await putSetting('support_email', clean)
      } else {
        await putSetting('support_email', '')
      }
    } else if (name in NGN_SETTINGS) {
      await putSetting(NGN_SETTINGS[name as keyof typeof NGN_SETTINGS], toUnits(String(val), 2).toString())
    } else {
      await putSetting(SETTING_MAP[name as keyof typeof SETTING_MAP].key, String(val))
    }
  }
  if (Number(await setting('risk_review_score')) > Number(await setting('risk_block_score'))) {
    for (const k of ['risk_review_score', 'risk_block_score']) await putSetting(k, String(before[k === 'risk_review_score' ? 'riskReviewScore' : 'riskBlockScore']))
    throw new HttpError(400, 'Review score cannot exceed the block score')
  }
  const after = await readSettings()
  await audit(c.user.id, 'settings.update', 'settings', before, after)
  return { settings: after }
})

/* ---- assets and rates ---- */
route('GET', '/api/admin/assets', 'support', async () => ({ assets: (await listAssets()).map(assetView) }))

route('PUT', '/api/admin/assets/:symbol', 'admin', async (c) => {
  const a = await getAsset(c.params.symbol)
  if (!a) throw new HttpError(404, 'Unknown asset')
  const b = body(c, z.object({ buyRate: dec, sellRate: dec, minNgn: dec, maxNgn: dec, enabled: z.boolean() }))
  const buy = toUnits(b.buyRate, 2), sell = toUnits(b.sellRate, 2)
  if (buy <= 0n || sell <= 0n) throw new HttpError(400, 'Rates must be above zero')
  if (buy < sell) throw new HttpError(400, 'Buy rate must be at least the sell rate (otherwise every round trip loses money)')
  const min = toUnits(b.minNgn, 2), max = toUnits(b.maxNgn, 2)
  if (min >= max) throw new HttpError(400, 'Minimum must be below maximum')
  const before = assetView(a)
  await run(
    `UPDATE assets SET buy_rate_kobo=?, sell_rate_kobo=?, min_ngn_kobo=?, max_ngn_kobo=?, enabled=?, rate_version=rate_version+1, rate_source='founder', updated_at=? WHERE symbol=?`,
    buy.toString(), sell.toString(), min.toString(), max.toString(), b.enabled ? 1 : 0, now(), a.symbol,
  )
  const after = assetView(await getAsset(a.symbol) as typeof a)
  await audit(c.user.id, 'asset.update', a.symbol, before, after)
  return { asset: after }
})

/* ---- users ---- */
interface AdminUserRow {
  id: string
  email: string | null
  name: string
  username: string | null
  role: string
  kyc_tier: number
  status: string
  dev_preview: number
  created_at: number
  ngn_kobo: string
  order_count: number
}

route('GET', '/api/admin/users', 'support', async (c) => {
  const { limit, offset } = parsePage(c.url)
  const q = (c.url.searchParams.get('q') ?? '').trim()
  const role = (c.url.searchParams.get('role') ?? '').trim()
  const where: string[] = ['1=1']
  const args: (string | number)[] = []
  if (q) {
    const p = likePattern(q)
    where.push("(LOWER(COALESCE(u.email, '')) LIKE ? ESCAPE '\\' OR LOWER(u.name) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(u.username, '')) LIKE ? ESCAPE '\\')")
    args.push(p, p, p)
  }
  if (role) {
    where.push('u.role = ?')
    args.push(role)
  }
  const whereSql = where.join(' AND ')
  const [totalRow, rows] = await Promise.all([
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM users u WHERE ${whereSql}`, ...args),
    all<AdminUserRow>(
      `SELECT u.id, u.email, u.name, u.username, u.role, u.kyc_tier, u.status, u.dev_preview, u.created_at,
         COALESCE((SELECT l.balance_after FROM ledger_entries l WHERE l.owner=u.id AND l.asset='NGN' AND l.status='confirmed' ORDER BY l.id DESC LIMIT 1), '0') AS ngn_kobo,
         (SELECT COUNT(*) FROM orders o WHERE o.user_id=u.id) AS order_count
       FROM users u
       WHERE ${whereSql}
       ORDER BY u.created_at DESC
       LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    ),
  ])
  return {
    users: rows.map((u) => ({
      id: u.id,
      email: u.email ?? null,
      name: u.name,
      username: u.username ?? null,
      role: u.role as Role,
      kycTier: Number(u.kyc_tier),
      status: u.status,
      devPreview: Boolean(u.dev_preview),
      createdAt: Number(u.created_at),
      ngn: fromUnits(BigInt(u.ngn_kobo || '0'), 2),
      orders: Number(u.order_count ?? 0),
    })),
    total: Number(totalRow?.c ?? 0),
    limit,
    offset,
  }
})

route('PATCH', '/api/admin/users/:id', 'ops', async (c) => {
  const b = body(c, z.object({ status: z.enum(['active', 'suspended']).optional(), kycTier: z.number().int().min(1).max(3).optional() }))
  const u = await get<{ id: string; role: string; status: string; kyc_tier: number }>('SELECT id, role, status, kyc_tier FROM users WHERE id=?', c.params.id)
  if (!u) throw new HttpError(404, 'User not found')
  if (b.status) {
    if (u.role === 'founder') throw new HttpError(400, 'Founder accounts cannot be suspended')
    const targetRank = ROLE_RANK[u.role as Role] ?? 0
    const actorRank = ROLE_RANK[c.user.role]
    if (targetRank >= actorRank) throw new HttpError(403, 'You can only suspend or reinstate accounts with a lower role')
  }
  if (b.status) await run('UPDATE users SET status=? WHERE id=?', b.status, u.id)
  if (b.status === 'suspended') await run('DELETE FROM sessions WHERE user_id=?', u.id)
  if (b.kycTier) await run('UPDATE users SET kyc_tier=? WHERE id=?', b.kycTier, u.id)
  await audit(c.user.id, 'user.update', u.id, { status: u.status, kycTier: u.kyc_tier }, b)
  return { ok: true }
})

route('PATCH', '/api/admin/users/:id/role', 'founder', async (c) => {
  const b = body(c, z.object({ role: roleSchema }))
  const before = await tx(async () => {
    const u = await get<{ id: string; role: string; status: string }>('SELECT id, role, status FROM users WHERE id=?', c.params.id)
    if (!u) throw new HttpError(404, 'User not found')
    if (u.role === b.role) return { id: u.id, role: u.role as Role, changed: false }
    if (u.role === 'founder' && b.role !== 'founder') {
      const activeFounders = (await get<{ c: number }>("SELECT COUNT(*) c FROM users WHERE role='founder' AND status='active'"))?.c ?? 0
      if (Number(activeFounders) <= 1) throw new HttpError(400, 'Cannot demote the last active founder')
    }
    await run('UPDATE users SET role=? WHERE id=?', b.role, u.id)
    const oldRank = ROLE_RANK[u.role as Role] ?? 0
    const newRank = ROLE_RANK[b.role]
    if (newRank < oldRank) await run('DELETE FROM sessions WHERE user_id=?', u.id)
    return { id: u.id, role: u.role as Role, changed: true }
  })
  if (before.changed) await audit(c.user.id, 'user.role_change', before.id, { role: before.role }, { role: b.role })
  return { ok: true, role: b.role }
})

/* ---- orders, alerts, audit ---- */
route('GET', '/api/admin/orders', 'support', async (c) => {
  const { limit, offset } = parsePage(c.url)
  const status = (c.url.searchParams.get('status') ?? '').trim()
  const whereSql = status ? 'WHERE o.status=?' : ''
  const args: (string | number)[] = status ? [status] : []
  const [totalRow, rows] = await Promise.all([
    get<{ c: number }>(`SELECT COUNT(*) AS c FROM orders o ${whereSql}`, ...args),
    all<OrderRow & { user_email: string | null }>(
      `SELECT o.*, u.email AS user_email FROM orders o LEFT JOIN users u ON u.id=o.user_id ${whereSql} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
      ...args,
      limit,
      offset,
    ),
  ])
  const orders = await Promise.all(rows.map(async (o) => ({ ...(await orderView(o)), userEmail: o.user_email ?? null })))
  return { orders, total: Number(totalRow?.c ?? 0), limit, offset }
})

route('POST', '/api/admin/orders/:id/review', 'ops', async (c) => {
  const b = body(c, z.object({ action: z.enum(['approve', 'reject']) }))
  const o = await getOrder(c.params.id)
  if (!o || o.status !== 'flagged') throw new HttpError(409, 'Only flagged orders can be reviewed')
  if (b.action === 'reject') {
    await failOrder(o.id, 'rejected', 'Rejected by staff review')
  } else {
    const txRow = await get<{ verdict: string; status: string; amount: string }>('SELECT * FROM chain_txs WHERE order_id=? ORDER BY first_seen_at DESC LIMIT 1', o.id)
    if (o.side !== 'sell' || !txRow || txRow.verdict !== 'genuine' || txRow.amount !== o.crypto_amount || txRow.status !== 'finalized') {
      throw new HttpError(400, 'Approval needs a finalized, genuine deposit that matches the quote exactly. Reject instead.')
    }
    await setStatus(o.id, 'detected', 'review.approved', 'Approved after staff review')
    await enqueue(`order.payout:${o.id}:review`, 'order.payout', { orderId: o.id, instant: false })
  }
  await audit(c.user.id, `order.review.${b.action}`, o.id)
  return { ok: true }
})

route('GET', '/api/admin/alerts', 'support', async () => ({ alerts: await all('SELECT * FROM alerts ORDER BY id DESC LIMIT 100') }))
route('POST', '/api/admin/alerts/:id/resolve', 'ops', async (c) => {
  await run('UPDATE alerts SET resolved=1 WHERE id=?', c.params.id)
  await audit(c.user.id, 'alert.resolve', c.params.id)
  return { ok: true }
})
route('GET', '/api/admin/audit', 'support', async () => ({ logs: await all('SELECT a.*, COALESCE(u.email, u.name) AS actor FROM audit_logs a LEFT JOIN users u ON u.id=a.actor_id ORDER BY a.id DESC LIMIT 100') }))

/* ---- sandbox liquidity ---- */
route('POST', '/api/admin/liquidity', 'admin', async (c) => {
  const b = body(c, z.object({ asset: z.string().max(10), direction: z.enum(['add', 'remove']), amount: z.string().regex(/^\d+(\.\d+)?$/) }))
  const decimals = b.asset === 'NGN' ? 2 : (await getAsset(b.asset))?.decimals
  if (decimals === undefined) throw new HttpError(404, 'Unknown asset')
  const units = toUnits(b.amount, decimals)
  const before = await balanceOf('house', b.asset)
  await post({ owner: 'house', asset: b.asset, delta: b.direction === 'add' ? units : -units, reason: `founder ${b.direction} (sandbox liquidity)`, idem: `liq:${uid('l')}` })
  await audit(c.user.id, 'liquidity.adjust', b.asset, fromUnits(before, decimals), fromUnits(await balanceOf('house', b.asset), decimals))
  return { ok: true }
})
