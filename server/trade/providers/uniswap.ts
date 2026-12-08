/**
 * Uniswap v3 provider on mainnet networks, signed by the user's app wallet inside the unified trade module.
 *
 * Every contract address comes from Uniswap's published deployment list for that network (docs.uniswap.org).
 * Safety rules enforced here:
 * - On-chain deployment verification (cached per network): factory, quoter and router must have code, and
 *   quoter.factory() must match factory.
 * - Live quoting across all four fee tiers; empty pools are skipped and the highest output wins.
 * - Price impact measured against the pool's mid price (excluding the pool fee): warned > 1%, refused > 5%.
 * - Slippage strictly capped at 0.1%..1% (10..100 bps); minimum output is never zero.
 * - Native gas balance is checked during quote so unfunded wallets fail before PIN confirmation.
 * - Exact-amount ERC-20 approval (never unlimited), 20-minute deadline, simulateContract before writeContract,
 *   recipient always set to the user's own address, and output parsed from actual Transfer event logs.
 */
import { createWalletClient, encodeFunctionData, erc20Abi, formatEther, http, parseAbi, parseEventLogs, type Address } from 'viem'
import { HttpError } from '../../auth'
import { fromUnits } from '../../money'
import { scrub } from '../../rpc'
import { evmBroadcastUrl, evmChain, evmClient } from '../../wallet/chains'
import { withEvmAccount } from '../../wallet/keys'
import { isNative } from '../evm'
import type { Approval, ExecResult, FeeLine, Provider, ProviderQuote } from '../types'

export interface UniNetwork {
  id: string
  name: string
  factory: `0x${string}`
  quoter: `0x${string}`
  router: `0x${string}`
  explorerTx: string
}

export const UNI_NETWORKS: UniNetwork[] = [
  {
    id: 'ethereum',
    name: 'Ethereum',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984', // arc-studio-allow-onchain-literal
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // arc-studio-allow-onchain-literal
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // arc-studio-allow-onchain-literal
    explorerTx: 'https://etherscan.io/tx/',
  },
  {
    id: 'base',
    name: 'Base',
    factory: '0x33128a8f17eb47e92e5436f4595d216104e54fdc', // arc-studio-allow-onchain-literal
    quoter: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a', // arc-studio-allow-onchain-literal
    router: '0x2626664c2603336E57B271c5C0b26F421741e481', // arc-studio-allow-onchain-literal
    explorerTx: 'https://basescan.org/tx/',
  },
  {
    id: 'arbitrum',
    name: 'Arbitrum',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984', // arc-studio-allow-onchain-literal
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // arc-studio-allow-onchain-literal
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // arc-studio-allow-onchain-literal
    explorerTx: 'https://arbiscan.io/tx/',
  },
  {
    id: 'optimism',
    name: 'Optimism',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984', // arc-studio-allow-onchain-literal
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // arc-studio-allow-onchain-literal
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // arc-studio-allow-onchain-literal
    explorerTx: 'https://optimistic.etherscan.io/tx/',
  },
  {
    id: 'polygon',
    name: 'Polygon',
    factory: '0x1F98431c8aD98523631AE4a59f267346ea31F984', // arc-studio-allow-onchain-literal
    quoter: '0x61fFE014bA17989E743c5F6cB21bF9697530B21e', // arc-studio-allow-onchain-literal
    router: '0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45', // arc-studio-allow-onchain-literal
    explorerTx: 'https://polygonscan.com/tx/',
  },
]

export const FEE_TIERS = [100, 500, 3000, 10000] as const
export const UNI_DEFAULT_SLIPPAGE_BPS = 50
export const UNI_MIN_SLIPPAGE_BPS = 10
export const UNI_MAX_SLIPPAGE_BPS = 100
export const WARN_IMPACT_BPS = 100
export const BLOCK_IMPACT_BPS = 500
const DEADLINE_SECONDS = 1200n
const ZERO = '0x0000000000000000000000000000000000000000'

const factoryAbi = parseAbi(['function getPool(address,address,uint24) view returns (address)'])
const poolAbi = parseAbi([
  'function liquidity() view returns (uint128)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
])
const quoterAbi = parseAbi([
  'function factory() view returns (address)',
  'function quoteExactInputSingle((address tokenIn, address tokenOut, uint256 amountIn, uint24 fee, uint160 sqrtPriceLimitX96) params) returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)',
])
const routerAbi = parseAbi([
  'function multicall(uint256 deadline, bytes[] data) payable returns (bytes[] results)',
  'function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96) params) payable returns (uint256 amountOut)',
])

export const findUniNetwork = (id: string): UniNetwork | undefined => UNI_NETWORKS.find((n) => n.id === id)

const checked = new Map<string, Promise<void>>()

/** Confirms the listed Uniswap v3 contracts have code and point to the same factory on chain. Cached after first success. */
export function verifyDeployment(net: UniNetwork): Promise<void> {
  let p = checked.get(net.id)
  if (!p) {
    p = (async () => {
      const c = evmClient(net.id)
      for (const [what, address] of [['factory', net.factory], ['quoter', net.quoter], ['router', net.router]] as const) {
        const code = await c.getCode({ address })
        if (!code || code === '0x') {
          throw new HttpError(503, `Uniswap ${what} was not found on ${net.name}. Swaps are switched off here.`)
        }
      }
      const f = await c.readContract({ address: net.quoter, abi: quoterAbi, functionName: 'factory' })
      if (f.toLowerCase() !== net.factory.toLowerCase()) {
        throw new HttpError(503, `Uniswap contracts on ${net.name} do not match. Swaps are switched off here.`)
      }
    })()
    p.catch(() => checked.delete(net.id))
    checked.set(net.id, p)
  }
  return p
}

export interface UniRoute {
  fee: (typeof FEE_TIERS)[number]
  pool: Address
  out: bigint
  gas: bigint
  impactBps: number
}

interface UniInternal {
  feeTier: (typeof FEE_TIERS)[number]
  minOutRaw: string
  pool: Address
}

function parseInternal(raw: unknown): { feeTier: (typeof FEE_TIERS)[number]; minOutRaw: bigint } {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, 'Invalid Uniswap quote. Get a new quote.')
  const { feeTier, minOutRaw } = raw as Partial<UniInternal>
  if (typeof feeTier !== 'number' || !(FEE_TIERS as readonly number[]).includes(feeTier)) {
    throw new HttpError(400, 'Invalid Uniswap fee tier. Get a new quote.')
  }
  if (typeof minOutRaw !== 'string' || !/^\d{1,40}$/.test(minOutRaw) || BigInt(minOutRaw) <= 0n) {
    throw new HttpError(400, 'Invalid Uniswap minimum output. Get a new quote.')
  }
  return { feeTier: feeTier as (typeof FEE_TIERS)[number], minOutRaw: BigInt(minOutRaw) }
}

/** Quotes every fee tier with active liquidity and returns the highest output route plus mid-price impact in bps. */
export async function bestRoute(net: UniNetwork, tokenIn: Address, tokenOut: Address, amountIn: bigint): Promise<UniRoute | null> {
  const c = evmClient(net.id)
  const routes: UniRoute[] = []
  for (const fee of FEE_TIERS) {
    const pool = await c.readContract({ address: net.factory, abi: factoryAbi, functionName: 'getPool', args: [tokenIn, tokenOut, fee] })
    if (pool === ZERO) continue
    if ((await c.readContract({ address: pool, abi: poolAbi, functionName: 'liquidity' })) === 0n) continue
    try {
      const { result } = await c.simulateContract({
        address: net.quoter,
        abi: quoterAbi,
        functionName: 'quoteExactInputSingle',
        args: [{ tokenIn, tokenOut, amountIn, fee, sqrtPriceLimitX96: 0n }],
      })
      if (result[0] === 0n) continue
      const [sqrt] = await c.readContract({ address: pool, abi: poolAbi, functionName: 'slot0' })
      // token0 is the lower address. mid = token1 per token0 in raw units = (sqrtPriceX96 / 2^96)^2.
      const mid = (Number(sqrt) / 2 ** 96) ** 2
      const inIsToken0 = BigInt(tokenIn) < BigInt(tokenOut)
      const expected = (inIsToken0 ? Number(amountIn) * mid : Number(amountIn) / mid) * (1 - fee / 1_000_000)
      const impactBps = expected > 0 ? Math.max(0, Math.round((1 - Number(result[0]) / expected) * 10_000)) : 0
      routes.push({ fee, pool, out: result[0], gas: result[3], impactBps })
    } catch {
      // This tier cannot fill the requested amount: skip it.
    }
  }
  return routes.sort((x, y) => (y.out > x.out ? 1 : y.out < x.out ? -1 : 0))[0] ?? null
}

export const uniswap: Provider = {
  id: 'uniswap',
  name: 'Uniswap v3',

  unsupported(req, mode) {
    if (mode !== 'mainnet') return 'Uniswap v3 runs on mainnet networks'
    if (req.kind !== 'swap') return 'Uniswap v3 swaps only; it has no bridge'
    if (req.from.id !== req.to.id) return 'Swaps run on one network at a time'
    if (!findUniNetwork(req.from.id)) return `Uniswap v3 is not available on ${req.from.name}`
    if (!req.tokenIn.address || !req.tokenOut.address || isNative(req.tokenIn.address) || isNative(req.tokenOut.address)) {
      return 'Uniswap v3 swaps verified ERC-20 tokens only'
    }
    if (!Number.isInteger(req.slippageBps) || req.slippageBps < UNI_MIN_SLIPPAGE_BPS || req.slippageBps > UNI_MAX_SLIPPAGE_BPS) {
      return `Uniswap v3 slippage must be between ${UNI_MIN_SLIPPAGE_BPS / 100}% and ${UNI_MAX_SLIPPAGE_BPS / 100}%`
    }
    return null
  },

  async getQuote(req, who, mode): Promise<ProviderQuote> {
    const why = this.unsupported(req, mode)
    if (why) throw new HttpError(422, why)
    const net = findUniNetwork(req.from.id) as UniNetwork
    await verifyDeployment(net)
    const tokenIn = req.tokenIn.address as Address
    const tokenOut = req.tokenOut.address as Address
    const me = who.evm as Address
    const client = evmClient(net.id)
    const route = await bestRoute(net, tokenIn, tokenOut, req.amountRaw)
    if (!route) {
      throw new HttpError(422, `No Uniswap pool can fill ${req.tokenIn.label} to ${req.tokenOut.label} for this amount on ${net.name}. Try a different pair or a smaller amount.`)
    }
    if (route.impactBps > BLOCK_IMPACT_BPS) {
      throw new HttpError(422, `Price impact would be ${(route.impactBps / 100).toFixed(2)}%, which is too high. Try a smaller amount.`)
    }
    const minOut = (route.out * BigInt(10_000 - req.slippageBps)) / 10_000n
    if (minOut <= 0n) {
      throw new HttpError(422, 'Minimum output after slippage would be zero. Try a larger amount.')
    }
    const allowance = await client.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'allowance', args: [me, net.router] })
    const needsApproval = allowance < req.amountRaw
    const gasPrice = await client.getGasPrice()
    const gasUnits = (needsApproval ? 70_000n : 0n) + (route.gas * 13n) / 10n + 60_000n
    const feeWei = gasUnits * gasPrice
    const eth = await client.getBalance({ address: me })
    if (eth < feeWei + feeWei / 2n) {
      throw new HttpError(400, `You need about ${formatEther(feeWei)} ${req.from.gasSymbol} on ${net.name} to pay the network fee, and have ${formatEther(eth)}.`)
    }
    const poolFee = (req.amountRaw * BigInt(route.fee)) / 1_000_000n
    const fees: FeeLine[] = [
      { type: 'provider', label: `Uniswap pool fee (${route.fee / 10_000}%)`, token: req.tokenIn.label, amount: fromUnits(poolFee, req.tokenIn.decimals) },
      { type: 'network', label: 'Network fee (estimated)', token: req.from.gasSymbol, amount: formatEther(feeWei) },
    ]
    const internal: UniInternal = { feeTier: route.fee, minOutRaw: minOut.toString(), pool: route.pool }
    return {
      provider: 'uniswap',
      providerName: `Uniswap v3 (${route.fee / 10_000}% pool)`,
      amountOut: fromUnits(route.out, req.tokenOut.decimals),
      amountOutRaw: route.out,
      minOut: fromUnits(minOut, req.tokenOut.decimals),
      fees,
      etaSeconds: 20,
      priceImpactBps: route.impactBps,
      route: [req.tokenIn.label, `Uniswap v3 (${route.fee / 10_000}%)`, req.tokenOut.label],
      internal,
    }
  },

  async checkApproval(req, _quote, who): Promise<Approval | null> {
    const net = findUniNetwork(req.from.id)
    if (!net || !req.tokenIn.address || isNative(req.tokenIn.address)) return null
    const have = await evmClient(net.id).readContract({
      address: req.tokenIn.address as Address,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [who.evm as Address, net.router],
    })
    return have >= req.amountRaw ? null : { token: req.tokenIn.address, spender: net.router, amountRaw: req.amountRaw, symbol: req.tokenIn.label }
  },

  async execute(req, quote, who, mode, progress): Promise<ExecResult> {
    const why = this.unsupported(req, mode)
    if (why) throw new HttpError(422, why)
    const net = findUniNetwork(req.from.id) as UniNetwork
    await verifyDeployment(net)
    const { feeTier, minOutRaw } = parseInternal(quote.internal)
    const tokenIn = req.tokenIn.address as Address
    const tokenOut = req.tokenOut.address as Address
    const me = who.evm as Address
    const client = evmClient(net.id)
    const hashes: string[] = []

    return await withEvmAccount(who.userId, async (account) => {
      const wc = createWalletClient({
        account,
        chain: evmChain(net.id),
        transport: http(evmBroadcastUrl(net.id), { timeout: 20_000 }),
      })

      await progress.step('approve', 'pending')
      let approveHash: `0x${string}` | undefined
      const allowance = await client.readContract({ address: tokenIn, abi: erc20Abi, functionName: 'allowance', args: [me, net.router] })
      if (allowance < req.amountRaw) {
        approveHash = await wc.writeContract({
          address: tokenIn,
          abi: erc20Abi,
          functionName: 'approve',
          args: [net.router, req.amountRaw],
        })
        hashes.push(approveHash)
        const ar = await client.waitForTransactionReceipt({ hash: approveHash, timeout: 120_000 })
        if (ar.status !== 'success') {
          const link = net.explorerTx + approveHash
          const err = 'The approval failed on chain'
          await progress.step('approve', 'error', { txHash: approveHash, explorerUrl: link, error: err })
          return { ok: false, txHashes: hashes, explorerUrl: link, error: err }
        }
      }
      await progress.step(
        'approve',
        'success',
        approveHash ? { txHash: approveHash, explorerUrl: net.explorerTx + approveHash } : undefined,
      )

      await progress.step('swap', 'pending')
      try {
        const head = await client.getBlock()
        const deadline = head.timestamp + DEADLINE_SECONDS
        const data = encodeFunctionData({
          abi: routerAbi,
          functionName: 'exactInputSingle',
          args: [{ tokenIn, tokenOut, fee: feeTier, recipient: me, amountIn: req.amountRaw, amountOutMinimum: minOutRaw, sqrtPriceLimitX96: 0n }],
        })
        // Simulate before broadcasting: a revert (price moved past minimum, deadline, pool change) sends nothing.
        const { request } = await client.simulateContract({
          account,
          address: net.router,
          abi: routerAbi,
          functionName: 'multicall',
          args: [deadline, [data]],
        })
        const sh = await wc.writeContract(request)
        hashes.push(sh)
        const sr = await client.waitForTransactionReceipt({ hash: sh, timeout: 120_000 })
        const link = net.explorerTx + sh
        if (sr.status !== 'success') {
          const err = 'The swap failed on chain'
          await progress.step('swap', 'error', { txHash: sh, explorerUrl: link, error: err })
          return { ok: false, txHashes: hashes, explorerUrl: link, error: err }
        }
        const received = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: sr.logs })
          .filter((l) => l.address.toLowerCase() === tokenOut.toLowerCase() && String(l.args.to).toLowerCase() === me.toLowerCase())
          .reduce((sum, l) => sum + (l.args.value as bigint), 0n)
        const amountOut = fromUnits(received, req.tokenOut.decimals)
        await progress.step('swap', 'success', { txHash: sh, explorerUrl: link })
        return { ok: true, amountOut, txHashes: hashes, explorerUrl: link }
      } catch (e) {
        const msg = scrub(e)
        await progress.step('swap', 'error', { error: msg })
        return { ok: false, txHashes: hashes, error: msg }
      }
    })
  },
}
