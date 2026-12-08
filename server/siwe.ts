/**
 * Sign-In with Ethereum (EIP-4361) server verification with single-use SQLite/libSQL nonces.
 * Verifies EOA ECDSA signatures offline via `viem` without requiring an external RPC call.
 */
import { getAddress, isAddress, verifyMessage } from 'viem'
import { generateSiweNonce, parseSiweMessage, validateSiweMessage } from 'viem/siwe'
import { HttpError } from './auth'
import { CONFIG } from './config'
import { now, run } from './db'

const MAX_MESSAGE_LEN = 4096
const MAX_SIG_LEN = 2048
const HEX_SIG = /^0x[0-9a-fA-F]{130,}$/
const AUTHORITY = /^[a-z0-9.\-:[\]]+$/
const FUTURE_SKEW_MS = 5 * 60_000
const CLEAN_INTERVAL_MS = 60_000

let lastCleanupAt = 0

function normalizeDomain(raw: string): string {
  const s = raw.trim().toLowerCase()
  if (!s || !AUTHORITY.test(s)) return ''
  return s.replace(/:(80|443)$/, '')
}

/** Deletes expired SIWE nonces older than one minute past their expiry. */
export async function cleanExpiredNonces(): Promise<void> {
  await run('DELETE FROM auth_nonces WHERE expires_at < ?', now() - 60_000)
}

/** Issues a single-use cryptographic SIWE nonce persisted in `auth_nonces`. */
export async function issueSiweNonce(ip: string): Promise<{ nonce: string; expiresAt: number }> {
  const t = now()
  const nonce = generateSiweNonce()
  const expiresAt = t + CONFIG.siwe.nonceTtlMs
  await run('INSERT INTO auth_nonces(nonce, ip, expires_at) VALUES (?,?,?)', nonce, ip.slice(0, 64), expiresAt)
  if (t - lastCleanupAt >= CLEAN_INTERVAL_MS) {
    lastCleanupAt = t
    await cleanExpiredNonces().catch(() => undefined)
  }
  return { nonce, expiresAt }
}

/**
 * Parses, validates, atomically consumes the single-use nonce, and verifies the ECDSA signature
 * of an EIP-4361 Sign-In with Ethereum message.
 */
export async function consumeSiweMessage(input: {
  message: string
  signature: string
  expectedDomain: string
}): Promise<{ address: string; chainId: number; nonce: string }> {
  if (typeof input.message !== 'string' || input.message.length < 20 || input.message.length > MAX_MESSAGE_LEN) {
    throw new HttpError(401, 'Invalid Sign-In with Ethereum message')
  }
  if (typeof input.signature !== 'string' || input.signature.length > MAX_SIG_LEN || !HEX_SIG.test(input.signature)) {
    throw new HttpError(401, 'Invalid wallet signature')
  }

  let parsed: ReturnType<typeof parseSiweMessage>
  try {
    parsed = parseSiweMessage(input.message)
  } catch {
    throw new HttpError(401, 'Invalid Sign-In with Ethereum message')
  }

  if (
    !parsed.address ||
    !isAddress(parsed.address) ||
    !parsed.domain ||
    !parsed.nonce ||
    parsed.nonce.length < 8 ||
    !parsed.uri ||
    parsed.version !== '1' ||
    typeof parsed.chainId !== 'number' ||
    !Number.isInteger(parsed.chainId) ||
    parsed.chainId <= 0
  ) {
    throw new HttpError(401, 'Incomplete Sign-In with Ethereum message')
  }

  const configuredDomain = (process.env.SIWE_DOMAIN ?? CONFIG.siwe.domain ?? '').trim()
  const expected = normalizeDomain(configuredDomain || input.expectedDomain)
  const actual = normalizeDomain(parsed.domain)
  if (!expected || !actual || actual !== expected) {
    throw new HttpError(401, 'Sign-in domain does not match this application')
  }

  const t = now()
  if (parsed.issuedAt && parsed.issuedAt.getTime() > t + FUTURE_SKEW_MS) {
    throw new HttpError(401, 'Sign-In with Ethereum message issuedAt is in the future')
  }

  const checksumAddr = getAddress(parsed.address)
  const validFields = validateSiweMessage({
    message: parsed,
    address: checksumAddr,
    domain: parsed.domain,
    nonce: parsed.nonce,
    time: new Date(t),
  })
  if (!validFields) {
    throw new HttpError(401, 'Invalid or expired Sign-In with Ethereum message')
  }

  // Atomically consume single-use nonce so concurrent replays cannot both succeed.
  const consumed = await run(
    'UPDATE auth_nonces SET used_at=? WHERE nonce=? AND used_at IS NULL AND expires_at>?',
    t,
    parsed.nonce,
    t,
  )
  if (consumed.changes !== 1) {
    throw new HttpError(401, 'Sign-in nonce is invalid, expired, or already used')
  }

  let ok = false
  try {
    ok = await verifyMessage({
      address: checksumAddr,
      message: input.message,
      signature: input.signature as `0x${string}`,
    })
  } catch {
    ok = false
  }
  if (!ok) {
    throw new HttpError(401, 'Invalid wallet signature')
  }

  return { address: checksumAddr, chainId: parsed.chainId, nonce: parsed.nonce }
}
