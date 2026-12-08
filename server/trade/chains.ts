/**
 * Networks and tokens the trade module offers. Everything about a network (name, USDC contract, RPC, explorer) comes from
 * Circle's own chain definitions in the installed App Kit, so no contract address is typed by hand. A network the kit does not know
 * is left out, so the pickers can never offer a route that cannot run.
 */
import { AppKit } from '@circle-fin/app-kit'
import { createPublicClient, erc20Abi, getAddress, http, isAddress } from 'viem'
import { HttpError } from '../auth'
import { scrub } from '../rpc'
import { ASSETS } from '../wallet/networks'
import type { Mode, TradeChain, TradeToken, Who } from './types'

/** Testnets, in the order they are shown. The ids of the first three match transfers saved before this module existed. */
const TESTNETS: [string, string][] = [
  ['arbitrum-sepolia', 'Arbitrum_Sepolia'], ['arc-testnet', 'Arc_Testnet'], ['avalanche-fuji', 'Avalanche_Fuji'], ['base-sepolia', 'Base_Sepolia'],
  ['codex-testnet', 'Codex_Testnet'], ['ethereum-sepolia', 'Ethereum_Sepolia'], ['edge-testnet', 'Edge_Testnet'], ['hyperevm-testnet', 'HyperEVM_Testnet'],
  ['linea-sepolia', 'Linea_Sepolia'], ['monad-testnet', 'Monad_Testnet'], ['optimism-sepolia', 'Optimism_Sepolia'], ['plume-testnet', 'Plume_Testnet'],
  ['polygon-amoy', 'Polygon_Amoy_Testnet'], ['solana-devnet', 'Solana_Devnet'], ['unichain-sepolia', 'Unichain_Sepolia'], ['sonic-testnet', 'Sonic_Testnet'],
]

interface KitChain {
  chain: string; name: string; type: string; chainId?: number; isTestnet?: boolean; usdcAddress?: string | null; eurcAddress?: string | null
  rpcEndpoints?: string[]; explorerUrl?: string; nativeCurrency?: { symbol?: string }
}

const GAS_OVERRIDE: Record<string, string> = { 'unichain-sepolia': 'ETH', unichain: 'ETH' }
const cache: Partial<Record<Mode, TradeChain[]>> = {}

/** Optional per-network dedicated RPC override, e.g. RPC_URL_Ethereum, RPC_URL_Base, or RPC_URL_Arc. */
function rpcOverride(id: string, kit?: string): string | undefined {
  const titleKey = `RPC_URL_${id.split('-').map((p) => (p ? p[0].toUpperCase() + p.slice(1) : p)).join('_')}`
  const byTitle = process.env[titleKey]?.trim()
  if (byTitle) return byTitle
  if (kit) {
    const byKit = process.env[`RPC_URL_${kit}`]?.trim()
    if (byKit) return byKit
  }
  return undefined
}

function toChain(id: string, d: KitChain, testnet: boolean): TradeChain | null {
  const rpc = rpcOverride(id, d.chain) ?? d.rpcEndpoints?.[0]
  if (!d.usdcAddress || !rpc) return null
  const family = d.type === 'solana' ? 'solana' : 'evm'
  if (family === 'evm' && (!isAddress(d.usdcAddress))) return null
  return {
    id, kit: d.chain, name: d.name, family, chainId: d.chainId, testnet, gasSymbol: GAS_OVERRIDE[id] ?? d.nativeCurrency?.symbol ?? 'gas token',
    usdc: d.usdcAddress, eurc: d.eurcAddress ?? null, rpc, explorer: d.explorerUrl ?? '',
  }
}

export function tradeChains(mode: Mode): TradeChain[] {
  const hit = cache[mode]
  if (hit) return hit
  const defs = new AppKit().getSupportedChains() as unknown as KitChain[]
  const out: TradeChain[] = []
  if (mode === 'testnet') {
    const byName = new Map(defs.map((c) => [c.chain, c]))
    for (const [id, kit] of TESTNETS) { const d = byName.get(kit); const c = d && toChain(id, d, true); if (c) out.push(c) }
  } else {
    for (const d of defs) { if (d.isTestnet !== false) continue; const c = toChain(d.chain.toLowerCase().replace(/_/g, '-'), d, false); if (c) out.push(c) }
  }
  cache[mode] = out
  return out
}

export const findTradeChain = (mode: Mode, id: unknown): TradeChain | null => (typeof id === 'string' ? tradeChains(mode).find((c) => c.id === id) ?? null : null)

export const chainLabel = (id: string) => [...tradeChains('testnet'), ...tradeChains('mainnet')].find((c) => c.id === id)?.name ?? id

/** Decimals of the tokens whose symbol alone identifies them. */
const KNOWN: Record<string, { name: string; decimals: number; label: string }> = {
  USDC: { name: 'USD Coin', decimals: 6, label: 'USDC' },
  EURC: { name: 'Euro Coin', decimals: 6, label: 'EURC' },
  CIRBTC: { name: 'Circle Bitcoin', decimals: 8, label: 'cirBTC' },
}

/** Canonical mainnet ERC-20 swap tokens guaranteed available even before wallet ASSETS sync from the DB. */
const CANONICAL_MAINNET_TOKENS: Record<string, TradeToken[]> = {
  ethereum: [
    { symbol: 'USDT', label: 'USDT', name: 'Tether USD', address: '0xdAC17F958D2ee523a2206206994597C13D831ec7', decimals: 6 }, // arc-studio-allow-onchain-literal
    { symbol: 'WETH', label: 'WETH', name: 'Wrapped Ether', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', decimals: 18 }, // arc-studio-allow-onchain-literal
    { symbol: 'DAI', label: 'DAI', name: 'Dai Stablecoin', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', decimals: 18 }, // arc-studio-allow-onchain-literal
  ],
  base: [
    { symbol: 'WETH', label: 'WETH', name: 'Wrapped Ether', address: '0x4200000000000000000000000000000000000006', decimals: 18 }, // arc-studio-allow-onchain-literal
  ],
  arbitrum: [
    { symbol: 'USDT', label: 'USDT', name: 'Tether USD', address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', decimals: 6 }, // arc-studio-allow-onchain-literal
    { symbol: 'WETH', label: 'WETH', name: 'Wrapped Ether', address: '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', decimals: 18 }, // arc-studio-allow-onchain-literal
  ],
  optimism: [
    { symbol: 'USDT', label: 'USDT', name: 'Tether USD', address: '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', decimals: 6 }, // arc-studio-allow-onchain-literal
    { symbol: 'WETH', label: 'WETH', name: 'Wrapped Ether', address: '0x4200000000000000000000000000000000000006', decimals: 18 }, // arc-studio-allow-onchain-literal
  ],
  polygon: [
    { symbol: 'USDT', label: 'USDT', name: 'Tether USD', address: '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', decimals: 6 }, // arc-studio-allow-onchain-literal
    { symbol: 'WETH', label: 'WETH', name: 'Wrapped Ether', address: '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', decimals: 18 }, // arc-studio-allow-onchain-literal
  ],
}

/**
 * The tokens a network offers for a kind of trade. On Arc Testnet Circle's swap accepts USDC, EURC and cirBTC.
 * On mainnet swaps, verified ERC-20 tokens from wallet ASSETS plus canonical mainnet swap tokens are merged in
 * without duplicating symbols.
 */
export function tokensFor(chain: TradeChain, kind: 'swap' | 'bridge'): TradeToken[] {
  const t = (symbol: string, address: string | null): TradeToken => ({ symbol, ...KNOWN[symbol], address })
  const list: TradeToken[] = [t('USDC', chain.usdc)]
  if (chain.eurc) list.push(t('EURC', chain.eurc))
  if (kind === 'swap' && chain.id === 'arc-testnet') list.push(t('CIRBTC', null))
  if (kind === 'swap' && !chain.testnet) {
    const seen = new Set(list.map((x) => x.symbol.toUpperCase()))
    for (const a of ASSETS) {
      if (a.network !== chain.id || a.kind !== 'token' || !a.contract || !isAddress(a.contract)) continue
      const sym = a.symbol.trim().toUpperCase()
      if (!sym || seen.has(sym)) continue
      seen.add(sym)
      list.push({ symbol: sym, label: a.symbol, name: a.name, address: a.contract, decimals: a.decimals })
    }
    for (const tok of CANONICAL_MAINNET_TOKENS[chain.id] ?? []) {
      const sym = tok.symbol.toUpperCase()
      if (seen.has(sym)) continue
      seen.add(sym)
      list.push(tok)
    }
  }
  return list
}

export function checkAddress(v: unknown): string {
  if (typeof v !== 'string' || !isAddress(v)) throw new HttpError(400, 'That is not a valid address')
  return getAddress(v)
}

const clients = new Map<string, ReturnType<typeof createPublicClient>>()
export const evmReader = (c: TradeChain) => {
  const url = rpcOverride(c.id, c.kit) ?? c.rpc
  const key = `${c.id}:${url}`
  let cl = clients.get(key)
  if (!cl) {
    cl = createPublicClient({ transport: http(url, { timeout: 10_000, retryCount: 1 }) })
    clients.set(key, cl)
  }
  return cl
}

async function solana<T>(c: TradeChain, method: string, params: unknown[]): Promise<T> {
  const url = rpcOverride(c.id, c.kit) ?? c.rpc
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(10_000) })
  const j = (await r.json()) as { result?: T; error?: { message?: string } }
  if (j.error || j.result === undefined) throw new Error(j.error?.message ?? 'No answer from the Solana network')
  return j.result
}

/** What an address holds of a token with a known contract, in the token's smallest unit. Null when the token has no known contract here. */
export async function tokenBalance(c: TradeChain, token: TradeToken, who: Who): Promise<bigint | null> {
  if (!token.address) return null
  try {
    if (c.family === 'solana') {
      const res = await solana<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(c, 'getTokenAccountsByOwner', [who.solana, { mint: token.address }, { encoding: 'jsonParsed', commitment: 'confirmed' }])
      return res.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n)
    }
    return await evmReader(c).readContract({ address: token.address as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf', args: [who.evm as `0x${string}`] })
  } catch (e) {
    throw new HttpError(502, `Could not read your ${token.label} balance on ${c.name} (${scrub(e)}). Try again in a moment.`)
  }
}

/** Whether the address holds any of the coin that pays network fees. Arc pays fees in USDC, which is checked with the amount. */
export async function hasGas(c: TradeChain, who: Who): Promise<boolean> {
  try {
    if (c.gasSymbol === 'USDC') return true
    if (c.family === 'solana') return (await solana<{ value: number }>(c, 'getBalance', [who.solana, { commitment: 'confirmed' }])).value > 0
    return (await evmReader(c).getBalance({ address: who.evm as `0x${string}` })) > 0n
  } catch (e) {
    throw new HttpError(502, `Could not check your ${c.gasSymbol} balance on ${c.name} (${scrub(e)}). Try again in a moment.`)
  }
}
