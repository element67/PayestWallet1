/* oxlint-disable */
/**
 * Operator-only seed recovery. Run in a trusted terminal, never through the app or an AI agent:
 *   bun scripts/wallet-recovery.ts <userId> --i-understand
 * Reads the database (SELECT only), decrypts with WALLET_MASTER_KEY (falling back to WALLET_MASTER_KEY_PREV
 * during key rotation), prints the phrase to this terminal only, and appends a line to recovery-audit.log.
 * Keep the master key in a secrets manager and back it up separately from the database.
 */
import { createDecipheriv } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { sql } from './pg'

const HEX_64 = /^[0-9a-fA-F]{64}$/

function decryptWrapped(key: Buffer, iv: string, tag: string, ct: string, aad: string): string {
  const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8')
}

const [userId, flag] = process.argv.slice(2)
if (!userId || flag !== '--i-understand') {
  console.error('Usage: bun scripts/wallet-recovery.ts <userId> --i-understand')
  process.exit(1)
}

const primaryHex = process.env.WALLET_MASTER_KEY?.trim()
if (!primaryHex || !HEX_64.test(primaryHex)) {
  throw new Error('WALLET_MASTER_KEY must be set to exactly 64 hex characters')
}
const prevHex = process.env.WALLET_MASTER_KEY_PREV?.trim()
if (prevHex && !HEX_64.test(prevHex)) {
  throw new Error('WALLET_MASTER_KEY_PREV must be exactly 64 hex characters when set')
}

let row: { mnemonic_enc: string; key_version: number } | null = null
try {
  const rows = (await sql.unsafe('SELECT mnemonic_enc, key_version FROM wallets WHERE user_id=?', [userId])) as unknown as {
    mnemonic_enc: string
    key_version: number
  }[]
  row = rows[0] ?? null
} finally {
  sql.end()
}

if (!row) throw new Error('No wallet for that user')
const parts = row.mnemonic_enc.split('.')
if (parts.length !== 4 || (parts[0] !== 'v1' && parts[0] !== 'v2')) {
  throw new Error('Invalid wrapped wallet key format')
}
const [, iv, tag, ct] = parts

let phrase: string
try {
  phrase = decryptWrapped(Buffer.from(primaryHex, 'hex'), iv, tag, ct, userId)
} catch (err) {
  if (!prevHex) throw err
  phrase = decryptWrapped(Buffer.from(prevHex, 'hex'), iv, tag, ct, userId)
}

appendFileSync('recovery-audit.log', `${new Date().toISOString()} recovery of wallet for ${userId} (key v${row.key_version})\n`)
console.log(`Recovery phrase for ${userId}:\n\n${phrase}\n\nClear your terminal history after copying it.`)
