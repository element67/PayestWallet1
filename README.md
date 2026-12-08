# Payest Wallet

A full-stack crypto wallet, mainnet DEX/bridge router, and crypto-to-Naira platform built with Next.js 15, Bun, and Turso libSQL.

## 1. Architecture Overview

- **Web & API (`Next.js 15 App Router` + `React 19` + `Tailwind CSS`)**: Customer screens live under `src/app/(app)/` inside one shared client frame (`src/AppFrame.tsx`), the admin console lives at `/admin`, and the API runs in-process at `src/app/api/[...path]/route.ts` backed by `server/app.ts`.
- **Database (`Turso / remote libSQL`)**: Connected lazily in `server/db.ts` using `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`. Schema migrations live in `db/migrations/` and run via `bun run db:migrate`. Money columns are stored as `TEXT` and summed in `BigInt`.
- **Double-Entry Immutable Ledger (`server/ledger.ts`)**: All Naira and exchange-credit balances are derived from confirmed `ledger_entries` (enforced by database triggers). Funds reserve to `sys:holding` before settlement or reversal.
- **Durable Background Worker (`worker/index.ts`)**: Separate Bun process coordinating the durable job queue (`jobs` table, including `trade.execute`), blockchain deposit monitors, transaction risk agent, and stale-trade sweeper. Takes a database lease (`process_locks`) so only one worker runs at a time.
- **5-Tier RBAC**: `user` → `support` → `ops` → `admin` → `founder`. Staff access to `/admin` and admin API routes is gated by minimum role level, with full audit logging in `audit_logs`.

## 2. Mainnet Crypto Stack

- **Multi-chain HD Wallets (`server/wallet/`)**: Per-user BIP-39 wallets encrypted at rest with `WALLET_MASTER_KEY` (bound to user ID; decrypted only inside signing callbacks) covering **Arc**, **Ethereum**, **Base**, **Arbitrum**, **Optimism**, **Polygon**, **BNB Chain**, **Solana**, and **Bitcoin**.
- **Unified Swap & Bridge Router (`server/trade/`)**: Mainnet by default (`ENABLE_MAINNET_INTEGRATIONS=true`, `trade_network_mode` defaults to `mainnet`), PIN-confirmed with HKDF-signed quotes (`KEYS.quoteHmac`) and durable worker execution:
  - **Uniswap v3** (`server/trade/providers/uniswap.ts`): Official mainnet Factory / QuoterV2 / SwapRouter02 across **Ethereum**, **Base**, **Arbitrum**, **Optimism**, and **Polygon** (10–100 bps slippage cap, exact-amount ERC-20 approvals, pre-broadcast simulation).
  - **Circle App Kit / CCTP** (`server/trade/providers/circle.ts`): Native burn-and-mint USDC & EURC bridges with Fast/Standard speed quotes and resumable execution, plus Arc stablecoin swaps.
  - **LI.FI Diamond** (`server/trade/providers/lifi.ts`): Cross-chain swaps and bridges restricted by strict contract allow-listing (defaults to the canonical mainnet LI.FI Diamond `0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae`; fails closed if `LIFI_ALLOWED_TARGETS` is explicitly blanked).
  - **AchSwap Developer API** (`server/trade/providers/achswap.ts`): Swaps on **Arc mainnet**, validated against AchSwap's `AchRouteExecutorV2` before signing.

## 3. Authentication

- **Customer Sign-In (`src/components/AuthScreen.tsx`)**: Passwordless **Google Sign-In** (Firebase Auth popup verified server-side via JWKS) and **Sign-In with Ethereum (SIWE / EIP-4361)** with single-use nonces.
- **Admin Sign-In (`/admin`)**: Supports **Google** (allow-listed via `ADMIN_GOOGLE_EMAILS` or promoted users), **SIWE**, and a collapsible **Operator password sign-in** for CLI-bootstrapped accounts (`bun run admin:promote --create`).
- **Sessions**: `HttpOnly`, same-origin cookies (`SameSite=Lax`, `Secure` in production) rotated periodically via `/api/auth/rotate`. Admin sessions use a shorter TTL (2 hours vs. 12 hours).

## 4. What You Need to Supply in `.env`

Copy `.env.example` to `.env` and populate:

| Variable(s) | Required | Purpose |
| --- | --- | --- |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Yes | Remote Turso libSQL database URL and auth token (server-side only). |
| `APP_ENCRYPTION_KEY`, `WALLET_MASTER_KEY`, `WEBHOOK_SECRET` | Yes | 64-hex-char keys (`bun -e "console.log(crypto.randomBytes(32).toString('hex'))"`). Back up `WALLET_MASTER_KEY` separately; losing it makes user seeds unrecoverable. |
| `NEXT_PUBLIC_FIREBASE_API_KEY`, `NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN`, `NEXT_PUBLIC_FIREBASE_PROJECT_ID`, `FIREBASE_PROJECT_ID` | For Google Auth | Firebase Web App config and project ID for Google sign-in. Optional `FIREBASE_SERVICE_ACCOUNT_JSON` enables custom token sync. |
| `ACHSWAP_API_KEY` | For Arc DEX | AchSwap Developer API key for Arc mainnet swaps. |
| `RPC_URL_Arc`, `RPC_URL_Ethereum`, `RPC_URL_Base`, `RPC_URL_Arbitrum`, `RPC_URL_Optimism`, `RPC_URL_Polygon`, `RPC_URL_Solana` | Optional | Dedicated mainnet RPC URLs (recommended for production to avoid public RPC rate limits). |
| `LIFI_API_KEY`, `KIT_KEY` | Optional | Higher rate limits for LI.FI and Circle App Kit. |
| `ADMIN_GOOGLE_EMAILS` | Optional | Comma-separated Google emails auto-granted admin access on sign-in. |

## 5. What's Left for Your Team

- **Licensed Naira Bank & Bills Rails**: `realMoney` is hard-coded `false` and `PAYMENT_MODE` accepts only `SANDBOX` (`server/config.ts`). Naira payouts, virtual accounts, transfers, and bill payments are currently sandbox-stubbed behind adapter interfaces in `server/providers.ts` and `server/naira/providers.ts`. Plug in your licensed Nigerian payment processor / banking partner and KYC provider before enabling live Naira settlement.
- **Admin Operations Setup**: After migrating and promoting your first founder account, sign into `/admin` to configure watch-only vault addresses (`Limits and fees`), publish live exchange rates (`Rates`), verify/adjust per-asset trade and send limits, and optionally set a trade service fee wallet (0–1%).
- **Production Infrastructure**: Supply dedicated mainnet RPC URLs, set `TRUST_PROXY=true` (and `TRUSTED_PROXY_HOPS`) if behind a reverse proxy, and configure `SIWE_DOMAIN` / `FRAME_ANCESTORS` for your production domain.

## 6. Commands

```bash
# Install dependencies
bun install

# Apply Turso / libSQL database migrations
bun run db:migrate

# Bootstrap or promote a founder/admin account
bun run admin:promote --create --email founder@example.com --name "Founder" --role founder

# Start Next.js app + API + background worker locally
bun run dev

# Run typecheck and security/audit test suite (uses throwaway local DB, never touches Turso)
bun run typecheck
bun test

# Build and run production stack (migrate + web + worker) with Docker Compose
docker compose up --build
```
