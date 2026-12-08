/**
 * Test environment. Runs before any test file: its own throwaway libSQL file, dummy secrets and sandbox mode, so tests
 * never touch the Turso database named in .env or a real chain. The values below are throwaway test secrets, not real credentials.
 */
import { afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const dir = mkdtempSync(path.join(tmpdir(), 'payest-test-'))
const file = path.join(dir, 'test.db').replace(/\\/g, '/')
process.env.TURSO_DATABASE_URL = `file:${file}`
delete process.env.TURSO_AUTH_TOKEN
process.env.AUTO_MIGRATE = 'true'
process.env.APP_ENCRYPTION_KEY = 'a'.repeat(64)
process.env.WEBHOOK_SECRET = 'b'.repeat(64)
process.env.WALLET_MASTER_KEY = 'c'.repeat(64)
delete process.env.WALLET_MASTER_KEY_PREV
process.env.DEV_PREVIEW = 'true'
process.env.PAYMENT_MODE = 'SANDBOX'
delete process.env.TRUST_PROXY
delete process.env.TRUSTED_PROXY_HOPS

afterAll(async () => {
  const { closeDb } = await import('../server/db')
  await closeDb()
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(dir, { recursive: true, force: true })
      return
    } catch {
      await new Promise((r) => setTimeout(r, 40))
    }
  }
})
