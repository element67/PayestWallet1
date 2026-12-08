/**
 * Server configuration validated with Zod. Secrets come from the environment only.
 * The server fails closed with variable-name-only errors (never printing secret values).
 */
import { z } from 'zod'
import { arcMainnet } from '../src/lib/arcChain'
import { getUsdc } from '../src/onchain-facts'

const HEX_64 = /^[0-9a-fA-F]{64}$/

const envSchema = z.object({
  APP_ENCRYPTION_KEY: z
    .string({ error: 'is required (must be exactly 64 hex characters)' })
    .trim()
    .regex(HEX_64, 'must be exactly 64 hex characters'),
  WALLET_MASTER_KEY: z
    .string({ error: 'is required (must be exactly 64 hex characters)' })
    .trim()
    .regex(HEX_64, 'must be exactly 64 hex characters'),
  WALLET_MASTER_KEY_PREV: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined))
    .refine((v) => v === undefined || HEX_64.test(v), 'must be exactly 64 hex characters when set'),
  WEBHOOK_SECRET: z
    .string({ error: 'is required (must be at least 32 characters)' })
    .trim()
    .min(32, 'must be at least 32 characters'),
  PAYMENT_MODE: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? v.toUpperCase() : 'SANDBOX'))
    .refine((v): v is 'SANDBOX' => v === 'SANDBOX', 'must be SANDBOX (the only payment mode supported by this build)'),
  PORT: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? Number(v) : 3001))
    .refine((n) => Number.isInteger(n) && n >= 1 && n <= 65535, 'must be an integer between 1 and 65535'),
  TRUST_PROXY: z.string().optional(),
  TRUSTED_PROXY_HOPS: z
    .string()
    .trim()
    .optional()
    .transform((v) => (v && v.length > 0 ? Number(v) : 1))
    .refine((n) => Number.isInteger(n) && n >= 1, 'must be a positive integer'),
  DEV_PREVIEW: z.string().optional(),
  AUTO_MIGRATE: z.string().optional(),
  ENABLE_MAINNET_INTEGRATIONS: z.string().optional(),
  FIREBASE_PROJECT_ID: z.string().optional(),
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  SIWE_DOMAIN: z.string().optional(),
  ADMIN_GOOGLE_EMAILS: z.string().optional(),
  RPC_URL_Arc: z.string().optional(),
})

const parsed = envSchema.safeParse(process.env)
if (!parsed.success) {
  const lines = parsed.error.issues.map((issue) => {
    const key = issue.path.length > 0 ? String(issue.path[0]) : 'ENV'
    return `  - ${key}: ${issue.message}`
  })
  throw new Error(`Invalid server configuration:\n${lines.join('\n')}`)
}

const env = parsed.data

const usdc = getUsdc(arcMainnet.id)
if (!usdc) throw new Error('USDC fact for Arc Mainnet is missing')

const adminGoogleEmails: ReadonlySet<string> = new Set(
  (env.ADMIN_GOOGLE_EMAILS ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
)

export const CONFIG = {
  port: env.PORT,
  /** Trust the X-Forwarded-For header only when explicitly told a trusted reverse proxy overwrites it. */
  trustProxy: env.TRUST_PROXY === 'true',
  /** How many proxies sit in front of the server. The client is the hop that many from the right of X-Forwarded-For. */
  trustedProxyHops: env.TRUSTED_PROXY_HOPS,
  /** Development preview: sign in without credentials. Sandbox money only. */
  devPreview: env.DEV_PREVIEW === 'true',
  /** Automatically apply migrations on first query (always enabled for file: databases). */
  autoMigrate: env.AUTO_MIGRATE === 'true',
  /** Enables mainnet quote/trade integrations (enabled by default; set ENABLE_MAINNET_INTEGRATIONS=false to disable). */
  mainnetIntegrations: env.ENABLE_MAINNET_INTEGRATIONS !== 'false',
  /**
   * Central payment mode for Naira bank rails. SANDBOX is the only mode this build supports: simulated bank providers.
   * Any other PAYMENT_MODE value stops the server at startup.
   */
  paymentMode: env.PAYMENT_MODE,
  /**
   * Real-money rails are NOT implemented in this build. Hard-coded false until a licensed payment provider
   * and custody signer are integrated.
   */
  realMoney: false as const,
  encryptionKey: Buffer.from(env.APP_ENCRYPTION_KEY, 'hex'),
  webhookSecret: env.WEBHOOK_SECRET,
  /** Wraps every wallet seed phrase. Separate from APP_ENCRYPTION_KEY so the two can be rotated independently. */
  walletMasterKey: Buffer.from(env.WALLET_MASTER_KEY, 'hex'),
  /** Optional previous wallet master key tried only when decrypting older wrapped seeds during key rotation. */
  walletMasterKeyPrev: env.WALLET_MASTER_KEY_PREV ? Buffer.from(env.WALLET_MASTER_KEY_PREV, 'hex') : null,
  sessionTtlMs: 12 * 60 * 60 * 1000,
  adminSessionTtlMs: 2 * 60 * 60 * 1000,
  webhookToleranceMs: 5 * 60 * 1000,
  firebase: {
    projectId: (env.FIREBASE_PROJECT_ID || env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || '').trim() || null,
    serviceAccountJson: (env.FIREBASE_SERVICE_ACCOUNT_JSON ?? '').trim() || null,
  },
  siwe: {
    domain: (env.SIWE_DOMAIN ?? '').trim() || null,
    nonceTtlMs: 5 * 60 * 1000,
  },
  adminGoogleEmails,
  arc: {
    chainId: arcMainnet.id,
    rpcUrl: (env.RPC_URL_Arc ?? '').trim() || arcMainnet.rpcUrls.default.http[0],
    usingProxy: false as const,
    usdcAddress: usdc.address.toLowerCase(),
    usdcDecimals: usdc.decimals,
  },
}

export const DEFAULT_SETTINGS: Record<string, string> = {
  fee_bps: '100', // 1.00%
  quote_ttl_sec: '60',
  instant_payout_limit_kobo: '50000000', // 500,000.00 NGN
  risk_block_score: '70',
  risk_review_score: '40',
  daily_limit_tier1_kobo: '50000000',
  daily_limit_tier2_kobo: '500000000',
  trade_network_mode: 'mainnet',
  wallet_limits: JSON.stringify({
    perTx: { USDC: '500', USDT: '500', EURC: '500', DAI: '500', ETH: '0.5', WETH: '0.5', WBTC: '0.01', cbBTC: '0.01', POL: '500', BNB: '1', SOL: '5', BTC: '0.01' },
    daily: { USDC: '2000', USDT: '2000', EURC: '2000', DAI: '2000', ETH: '2', WETH: '2', WBTC: '0.05', cbBTC: '0.05', POL: '2000', BNB: '5', SOL: '20', BTC: '0.05' },
  }),
  bank_transfer_fee_kobo: '2500', // NGN 25.00 per bank transfer
  daily_spend_limit_kobo: '500000000', // NGN 5,000,000 per user, rolling 24h, all Naira debits
  review_threshold_kobo: '300000000', // bank transfers at or above this wait for founder review
  large_flag_kobo: '100000000', // NGN 1,000,000: flagged for the fraud queue
  holds_enabled: 'true', // first-time counterparty hold on/off
  hold_threshold_kobo: '20000000', // NGN 200,000: payouts at or above this to a new destination wait out the hold
  hold_hours_tier2: '1', // hold length for KYC tier 2 accounts
  hold_hours_default: '24', // hold length for everyone else
  pin_lock_minutes: '30',
  velocity_block_count: '15', // payments in 10 minutes before new ones are refused
  velocity_flag_count: '8', // payments in 10 minutes before the account is flagged
  gas_fee_estimates: JSON.stringify({ USDC: '0.01', USDT: '1.00', BTC: '0.00005', SOL: '0.000005' }),
  // Founder-set gas fee in NGN per chain, added automatically to every exchange, buy, sell and swap on that chain.
  gas_fee_ngn: JSON.stringify({ arc: '5', ethereum: '500', base: '20', arbitrum: '20', optimism: '20', polygon: '10', bnb: '20', bitcoin: '1500', solana: '10' }),
  daily_withdraw_limit_kobo: '200000000', // 2,000,000.00 NGN equivalent per user per day
  confirmations_required: '2',
  order_expiry_min: '30',
  vault_address_arc: '',
  vault_address_solana: '', // watch-only wallets; Solana and Bitcoin deposits are not auto-detected yet
  vault_address_bitcoin: '',
  instant_payouts_enabled: 'true',
  platform_paused: 'false',
  support_ai_url: '',
  support_telegram_url: '',
  support_email: '',
  lifi_integrator: 'payest',
}
