/**
 * Settings and keys for the trade module. Keys come from the environment and are read only here, on the server; nothing in this
 * file is ever sent to the browser except yes/no flags saying whether a provider is configured.
 */
import { getAddress, isAddress } from 'viem'
import { all, run, setting } from '../db'
import type { Mode, ProviderId } from './types'

export const MAX_FEE_BPS = 100
export const DEFAULT_SLIPPAGE_BPS = 50
export const MAX_SLIPPAGE_BPS = 300
export const MIN_SLIPPAGE_BPS = 10

/**
 * ENABLE_MAINNET_INTEGRATIONS (default true). Set to "false" to restrict trading to Circle bridges and
 * Uniswap v3 swaps only, keeping LI.FI, AchSwap, and Circle swaps switched off. Read dynamically so runtime/test toggles take effect.
 */
export const mainnetIntegrationsEnabled = () => process.env.ENABLE_MAINNET_INTEGRATIONS !== 'false'

export const tradeMode = async (): Promise<Mode> => ((await setting('trade_network_mode')) === 'testnet' ? 'testnet' : 'mainnet')

/** The service fee in basis points and where it is paid. The fee is zero until a valid fee wallet is set. */
export async function tradeFee(): Promise<{ bps: number; wallet: string | null }> {
  const raw = Number(await setting('trade_fee_bps'))
  const wallet = (await setting('trade_fee_wallet')).trim()
  const bps = Number.isInteger(raw) && raw > 0 ? Math.min(raw, MAX_FEE_BPS) : 0
  return isAddress(wallet) && bps > 0 ? { bps, wallet: getAddress(wallet) } : { bps: 0, wallet: null }
}

export async function readTradeSettings() {
  return {
    mode: await tradeMode(),
    feeBps: Math.min(Math.max(Number(await setting('trade_fee_bps')) || 0, 0), MAX_FEE_BPS),
    feeWallet: (await setting('trade_fee_wallet')).trim(),
    mainnetAllowed: mainnetIntegrationsEnabled(),
  }
}

async function put(key: string, value: string) {
  await run('INSERT INTO settings(key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value)
}
export const saveTradeMode = (m: Mode) => put('trade_network_mode', m)
export const saveTradeFee = async (bps: number, wallet: string) => { await put('trade_fee_bps', String(bps)); await put('trade_fee_wallet', wallet) }
export const listSettingKeys = async () => (await all<{ key: string }>("SELECT key FROM settings WHERE key LIKE 'trade_%'")).map((r) => r.key)

/** Provider keys. KIT_KEY and LIFI_API_KEY are optional; ACHSWAP_API_KEY is required for AchSwap; Uniswap takes no key. */
export const providerKey = (p: ProviderId): string | undefined => {
  const v = p === 'circle' ? process.env.KIT_KEY : p === 'lifi' ? process.env.LIFI_API_KEY : p === 'achswap' ? process.env.ACHSWAP_API_KEY : undefined
  return v && v.trim() ? v.trim() : undefined
}

/** Which providers are set up, as yes/no only. */
export const providerStatus = (): Record<ProviderId, { configured: boolean; keyed: boolean }> => ({
  circle: { configured: true, keyed: Boolean(providerKey('circle')) },
  lifi: { configured: true, keyed: Boolean(providerKey('lifi')) },
  achswap: { configured: Boolean(providerKey('achswap')), keyed: Boolean(providerKey('achswap')) },
  uniswap: { configured: true, keyed: false },
})

/** Official LI.FI Diamond mainnet contract deployed identically across Ethereum, Base, Arbitrum, Optimism, Polygon, and BSC. */
export const DEFAULT_LIFI_ALLOWED_TARGETS = ['0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae'] // arc-studio-allow-onchain-literal

/**
 * Contract addresses LI.FI transactions may target. Defaults to `DEFAULT_LIFI_ALLOWED_TARGETS` when `LIFI_ALLOWED_TARGETS`
 * is unset; when explicitly set (including empty string), only valid comma-separated addresses are allowed (empty refuses execution).
 */
export const lifiAllowedTargets = (): string[] => {
  const raw = process.env.LIFI_ALLOWED_TARGETS
  if (raw === undefined) return [...DEFAULT_LIFI_ALLOWED_TARGETS]
  return raw
    .split(',')
    .map((a) => a.trim())
    .filter((a) => isAddress(a))
    .map((a) => a.toLowerCase())
}

/** LI.FI integrator tag, stored in DB settings (`lifi_integrator`, default `'payest'`). */
export async function lifiIntegrator(): Promise<string> {
  const raw = (await setting('lifi_integrator')) || 'payest'
  return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || 'payest'
}
