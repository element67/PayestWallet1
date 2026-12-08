/**
 * Every API route, registered once. Importing this module is what makes the routes exist, so both the Next.js route
 * handler (src/app/api/[...path]/route.ts) and the standalone Bun server (server/index.ts) import it.
 *
 * Performs zero top-level database or network I/O on import so `next build` stays clean; `ensureAppReady()` initializes
 * the database and in-memory token catalog lazily on first request.
 */
import './routes'
import './admin'
import './withdrawals'
import './naira/routes'
import './naira/admin'
import './naira/transfers'
import './wallet/routes'
import './tokens/routes'
import './trade/routes'
import './adminMonitor'
import './holdRoutes'
import './cryptoOps'
import './settings'
import './support'
import './balance'
import './testCredit'

import { ensureDbReady } from './db'
import { clientIp, handle as rawHandle } from './http'
import { every } from './timers'
import { refreshAssets } from './wallet/networks'
import { clearPortfolioCache } from './wallet/service'

const REGISTRY_REFRESH_MS = 300_000

const g = globalThis as unknown as {
  __nbAppReady?: Promise<void>
  __nbRegistryTimer?: ReturnType<typeof every>
}

/** Lazily ensures the DB is ready and loads the verified token catalog once, with a 5-minute background refresh. */
export function ensureAppReady(): Promise<void> {
  if (!g.__nbAppReady) {
    g.__nbAppReady = (async () => {
      await ensureDbReady()
      await refreshAssets()
      if (!g.__nbRegistryTimer) {
        const timer = every('registry-refresh', REGISTRY_REFRESH_MS, async () => {
          await refreshAssets()
          clearPortfolioCache()
        })
        timer.unref?.()
        g.__nbRegistryTimer = timer
      }
    })().catch((err) => {
      g.__nbAppReady = undefined
      throw err
    })
  }
  return g.__nbAppReady
}

export async function handle(req: Request, ip: string): Promise<Response> {
  await ensureAppReady()
  return await rawHandle(req, ip)
}

export { clientIp }
