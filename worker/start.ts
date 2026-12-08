/**
 * Everything that runs in the background: seeding, the durable job queue, chain monitors, the transaction agent and the
 * reconcile loop. It serves no HTTP. The Next.js app and the standalone server both start it through worker/index.ts or
 * server/index.ts; only one process at a time should run it (worker/index.ts takes a database lock to guarantee that).
 */
import { startHoldSweeper } from '../server/holds'
import { seedAssets } from '../server/assets'
import { reconcile } from '../server/agent'
import { ensureDbReady, run, now } from '../server/db'
import { executeNgnPayout, executeRelease, expireStaleOrders } from '../server/orders'
import { registerJob, startQueue } from '../server/queue'
import { startArcMonitor } from '../server/chain/arc'
import { sweepStalePayments } from '../server/naira/pay'
import { removeStarterBalances } from '../server/maintenance'
import { cleanExpiredNonces } from '../server/siwe'
import { startWalletMonitors } from '../server/wallet/monitor'
import { seedTokens } from '../server/tokens/seed'
import { onRegistryChange } from '../server/tokens/service'
import { verifyPending } from '../server/tokens/verify'
import { runTradeJob, sweepStaleTrades } from '../server/trade/service'
import { every } from '../server/timers'
import '../server/app' // the queue and agent use code that registers API routes; keep one registry per process

export async function startWorker() {
  await ensureDbReady()
  await seedAssets()
  await seedTokens()
  await onRegistryChange()
  // Check unverified contracts on-chain in the background, now and every six hours.
  void verifyPending(onRegistryChange).catch((e: unknown) => console.error('[verify-tokens]', e))
  every('verify-tokens', 6 * 3_600_000, () => verifyPending(onRegistryChange))
  await removeStarterBalances()

  registerJob('order.payout', async (p) => {
    await executeNgnPayout(String(p.orderId), Boolean(p.instant))
  })
  registerJob('order.release', async (p) => {
    await executeRelease(String(p.orderId))
  })
  registerJob('trade.execute', async (p) => {
    await runTradeJob(String(p.opId))
  })

  await startQueue()
  startArcMonitor()
  startWalletMonitors()
  every('reconcile', 15_000, async () => {
    await reconcile()
    await expireStaleOrders()
    await sweepStalePayments()
  })

  every('auth-cleanup', 5 * 60_000, async () => {
    await run('DELETE FROM sessions WHERE expires_at<?', now())
    await cleanExpiredNonces()
  })

  every('trade-sweep', 60_000, sweepStaleTrades)
  startHoldSweeper()

  // Non-Arc monitors run through the sandbox simulator (see chain/sim.ts).
  await run(
    `INSERT INTO monitor_state(chain,status,last_poll_at,mode,error) VALUES ('sandbox-sim','simulated',?,'simulated','Simulated chains: USDT, BTC, SOL')
     ON CONFLICT(chain) DO UPDATE SET last_poll_at=excluded.last_poll_at`,
    now(),
  )
}
