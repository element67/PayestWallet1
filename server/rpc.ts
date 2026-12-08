/**
 * Arc Mainnet RPC client. Resolves strictly from RPC_URL_Arc (or the default Arc Mainnet URL).
 * Never polls .env from disk and never falls back to a public endpoint when a configured RPC returns HTTP 401.
 * Error text is scrubbed so endpoint URLs and credentials are never stored or displayed.
 */
import { createPublicClient, http } from 'viem'
import { arcMainnet } from '../src/lib/arcChain'

let client: ReturnType<typeof createArcClient> | null = null
let clientUrl = ''

function createArcClient(url: string) {
  return createPublicClient({ chain: arcMainnet, transport: http(url, { timeout: 8000 }) })
}

export function arcRpcUrl(): string {
  return process.env.RPC_URL_Arc?.trim() || arcMainnet.rpcUrls.default.http[0]
}

export function arcClient() {
  const url = arcRpcUrl()
  if (!client || url !== clientUrl) {
    client = createArcClient(url)
    clientUrl = url
  }
  return client
}

export const rpcViaProxy = (): boolean => false

export function scrub(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (msg.includes('Status: 401') || /\b401\b/.test(msg)) {
    return 'Arc RPC endpoint returned HTTP 401 Unauthorized. Check RPC_URL_Arc credentials.'
  }
  return msg.replace(/https?:\/\/\S+/g, '[rpc url]').replace(/\s+/g, ' ').trim().slice(0, 160)
}
