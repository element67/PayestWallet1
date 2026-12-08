import { describe, expect, test } from 'bun:test'
import '../../server/wallet/routes'
import '../../server/trade/routes'
import { api, count, makeUser, PIN, tokenFor } from '../helpers'
import { get, now, run, uid } from '../../server/db'
import { FEE_TIERS, findUniNetwork, UNI_MAX_SLIPPAGE_BPS, UNI_NETWORKS, uniswap } from '../../server/trade/providers/uniswap'
import { activeProviders } from '../../server/trade/router'
import { buildRequest, confirmToken } from '../../server/trade/service'
import { walletLimits } from '../../server/wallet/service'

const good = {
  kind: 'swap',
  from: 'ethereum',
  to: 'ethereum',
  tokenIn: 'USDC',
  tokenOut: 'WETH',
  amount: '1',
  slippageBps: 50,
}

const EXPECTED_NETWORKS = ['ethereum', 'base', 'arbitrum', 'optimism', 'polygon'] as const

describe('Uniswap v3 unified provider checks', () => {
  test('all 5 mainnet deployments and valid fee tiers are configured', () => {
    expect(UNI_NETWORKS.map((n) => n.id)).toEqual([...EXPECTED_NETWORKS])
    for (const id of EXPECTED_NETWORKS) {
      const net = findUniNetwork(id)
      expect(net).toBeDefined()
      expect(net?.factory).toMatch(/^0x[0-9a-fA-F]{40}$/)
      expect(net?.quoter).toMatch(/^0x[0-9a-fA-F]{40}$/)
      expect(net?.router).toMatch(/^0x[0-9a-fA-F]{40}$/)
      expect(net?.explorerTx).toMatch(/^https:\/\/.+\/tx\/$/)
    }
    expect(findUniNetwork('arc')).toBeUndefined()
    expect(findUniNetwork('ethereum-sepolia')).toBeUndefined()
    expect(FEE_TIERS).toEqual([100, 500, 3000, 10000])
  })

  test('accepts ERC-20 mainnet swaps on all 5 networks and rejects testnet, bridges, unsupported chains, and slippage > 1%', () => {
    for (const id of EXPECTED_NETWORKS) {
      const req = buildRequest('mainnet', { ...good, from: id, to: id })
      expect(uniswap.unsupported(req, 'mainnet')).toBeNull()
    }
    const req = buildRequest('mainnet', good)
    expect(uniswap.unsupported(req, 'testnet')).toMatch(/mainnet/i)
    expect(uniswap.unsupported(buildRequest('mainnet', { ...good, slippageBps: UNI_MAX_SLIPPAGE_BPS }), 'mainnet')).toBeNull()
    expect(uniswap.unsupported(buildRequest('mainnet', { ...good, slippageBps: 150 }), 'mainnet')).toMatch(/slippage/i)
    expect(uniswap.unsupported(buildRequest('mainnet', { kind: 'swap', from: 'arc', to: 'arc', tokenIn: 'USDC', tokenOut: 'EURC', amount: '1', slippageBps: 50 }), 'mainnet')).toMatch(/not available/i)
    expect(uniswap.unsupported(buildRequest('mainnet', { kind: 'bridge', from: 'ethereum', to: 'base', tokenIn: 'USDC', amount: '1' }), 'mainnet')).toMatch(/bridge/i)
  })

  test('remains the active swap provider even when ENABLE_MAINNET_INTEGRATIONS is explicitly false', () => {
    const saved = process.env.ENABLE_MAINNET_INTEGRATIONS
    process.env.ENABLE_MAINNET_INTEGRATIONS = 'false'
    try {
      expect(activeProviders(buildRequest('mainnet', good)).map((p) => p.id)).toEqual(['uniswap'])
      delete process.env.ENABLE_MAINNET_INTEGRATIONS
      expect(activeProviders(buildRequest('mainnet', good)).map((p) => p.id)).toContain('uniswap')
    } finally {
      if (saved === undefined) delete process.env.ENABLE_MAINNET_INTEGRATIONS
      else process.env.ENABLE_MAINNET_INTEGRATIONS = saved
    }
  })
})

describe('Uniswap v3 via unified /api/trade endpoints', () => {
  const start = (extra: Record<string, unknown>) => ({
    ...good,
    provider: 'uniswap',
    pin: PIN,
    idempotencyKey: `idem-${uid('k')}`,
    confirmToken: 'x',
    expiresAt: now() + 60_000,
    ...extra,
  })

  test('stops swaps while platform is paused and enforces per-trade limit before touching the chain', async () => {
    const t = await tokenFor(await makeUser({ pin: true }))
    await run("UPDATE settings SET value='true' WHERE key='platform_paused'")
    try {
      expect((await api('POST', '/api/trade/quote', { token: t, body: good })).status).toBe(503)
    } finally {
      await run("UPDATE settings SET value='false' WHERE key='platform_paused'")
    }
    const limits = await walletLimits()
    const overAmount = String(Number(limits.perTx.USDC) + 1)
    const over = await api('POST', '/api/trade/quote', { token: t, body: { ...good, amount: overAmount } })
    expect(over.status).toBe(403)
    expect(String(over.json.error)).toMatch(/limit/i)
  })

  test('expired quote, tampered quote, excessive slippage and wrong PIN are refused before writing trade_ops', async () => {
    const u = await makeUser({ pin: true })
    const t = await tokenFor(u)
    expect((await api('POST', '/api/trade/start', { token: t, body: start({ expiresAt: now() - 1000 }) })).status).toBe(410)
    expect((await api('POST', '/api/trade/start', { token: t, body: start({}) })).status).toBe(400)

    const exp = now() + 60_000
    const req = buildRequest('mainnet', good)
    const sig = confirmToken(u.id, 'mainnet', 'uniswap', req, exp)
    expect((await api('POST', '/api/trade/start', { token: t, body: start({ confirmToken: sig, expiresAt: exp, amount: '2' }) })).status).toBe(400)

    const highSlipReq = buildRequest('mainnet', { ...good, slippageBps: 200 })
    const highSlipSig = confirmToken(u.id, 'mainnet', 'uniswap', highSlipReq, exp)
    expect((await api('POST', '/api/trade/start', { token: t, body: start({ slippageBps: 200, confirmToken: highSlipSig, expiresAt: exp }) })).status).toBe(422)

    const badPin = await api('POST', '/api/trade/start', { token: t, body: start({ confirmToken: sig, expiresAt: exp, pin: '0000' }) })
    expect([400, 401, 403]).toContain(badPin.status)
    expect(await count('SELECT COUNT(*) c FROM trade_ops WHERE user_id=?', u.id)).toBe(0)
  })

  test('idempotent start returns the existing trade_ops row and never creates a duplicate', async () => {
    const u = await makeUser({ pin: true })
    const t = await tokenFor(u)
    const key = `idem-${uid('k')}`
    await run(
      "INSERT INTO trade_ops(id,user_id,kind,provider,mode,from_chain,to_chain,token_in,token_out,amount_in,slippage_bps,status,steps,tx_hashes,address,recipient,idem_key,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      'trd_uni_first', u.id, 'swap', 'uniswap', 'mainnet', 'ethereum', 'ethereum', 'USDC', 'WETH', '1', 50, 'completed', '[]', '[]', '0xme', '0xme', key, now(), now(),
    )
    const r = await api('POST', '/api/trade/start', { token: t, body: start({ idempotencyKey: key }) })
    expect(r.status).toBe(200)
    expect((r.json.op as { id: string }).id).toBe('trd_uni_first')
    expect((r.json.op as { provider: string }).provider).toBe('uniswap')
    expect(await count('SELECT COUNT(*) c FROM trade_ops WHERE user_id=?', u.id)).toBe(1)
    expect(await get('SELECT 1 x FROM trade_ops WHERE id=?', 'trd_uni_first')).toBeTruthy()
  })
})
