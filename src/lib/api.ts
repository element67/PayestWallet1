/** Typed client for the Payest Wallet backend. Authentication uses `HttpOnly` same-origin cookies only. */

export type Role = 'user' | 'support' | 'ops' | 'admin' | 'founder'
export const ROLE_RANK: Record<Role, number> = { user: 0, support: 1, ops: 2, admin: 3, founder: 4 }

export const hasMinRole = (role: Role | null | undefined, min: Role): boolean =>
  Boolean(role && (ROLE_RANK[role] ?? 0) >= ROLE_RANK[min])

export const isStaffRole = (role: Role | null | undefined): boolean => hasMinRole(role, 'support')

export class ApiError extends Error {
  constructor(public status: number, message: string, public data: Record<string, unknown> = {}) {
    super(message)
  }
}

export async function api<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const data = (await res.json().catch(() => ({}))) as { error?: string } & T
  if (!res.ok) throw new ApiError(res.status, data.error ?? 'Request failed', data)
  return data
}

export interface PublicUser {
  id: string
  email: string | null
  name: string
  role: Role
  kycTier: number
  devPreview: boolean
  username?: string | null
  phone?: string | null
}

export interface AuthIdentity {
  id: string
  provider: string
  subject: string
  email: string | null
  createdAt: number
}

export interface IdentitiesResponse {
  hasPassword: boolean
  identities: AuthIdentity[]
}

export interface AppConfig {
  devPreview: boolean
  realMoney: boolean
  paymentMode: 'SANDBOX'
  mainnetIntegrations: boolean
  sandbox: boolean
  chainId: number
  usdcAddress: string
  vaultConfigured: boolean
  feeBps: number
  paused: boolean
  auth: {
    google: boolean
    siwe: boolean
    password: boolean
  }
}

export interface Asset {
  symbol: string; name: string; chain: string; decimals: number; enabled: boolean; monitoring: 'live' | 'simulated'
  contract: string | null; buyRate: string; sellRate: string; minNgn: string; maxNgn: string; rateVersion: number; rateSource: string; updatedAt: number
}
export interface Balances { ngn: string; simulated: boolean; assets: { symbol: string; amount: string; rate: string }[] }
export interface Quote {
  id: string; expiresAt: number; side: 'sell' | 'buy'; asset: string; cryptoAmount: string; grossNgn: string; feeNgn: string
  netNgn: string; rate: string; feeBps: number; rateVersion: number; rateSource: string; networkFeeNgn: string; platformFeeNgn: string
}
export interface OrderEvent { at: number; kind: string; detail: string }
export interface Order {
  id: string; side: 'sell' | 'buy'; asset: string; status: string; mode: 'live' | 'sandbox'; cryptoAmount: string; grossNgn: string
  feeNgn: string; netNgn: string; rate: string; payoutType: string | null; funding: string | null; destAddress: string | null
  fromAddress: string | null; depositAddress: string | null; instant: boolean; riskScore: number; riskFlags: string[]
  txHash: string | null; txUrl: string | null
  chainTx: { status: string; verdict: string; confirmations: number; simulated: boolean; detectLatencyMs: number | null } | null
  payment: { reference: string; status: string; direction: string; simulated: boolean } | null
  failureReason: string | null; createdAt: number; updatedAt: number; expiresAt: number | null; detectedAt: number | null
  payoutAt: number | null; completedAt: number | null; events?: OrderEvent[]; userEmail?: string
}
export interface BankAccount { id: string; bankName: string; accountName: string; masked: string }
export interface Notification { id: number; at: number; kind: string; title: string; body: string; read: number }
