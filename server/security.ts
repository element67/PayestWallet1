/** Cryptographic helpers, HKDF subkeys, portable password/PIN hashing, and bounded rate limiting. */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto'
import { CONFIG } from './config'

function deriveSubkey(info: string): Buffer {
  return Buffer.from(hkdfSync('sha256', CONFIG.encryptionKey, Buffer.alloc(0), info, 32))
}

/**
 * Domain-separated HKDF-SHA256 subkeys derived exclusively from APP_ENCRYPTION_KEY.
 * WALLET_MASTER_KEY is never used for HMACs or application-level encryption.
 */
export const KEYS = {
  bankEncryption: deriveSubkey('payest:bank-account:v1'),
  pinHmac: deriveSubkey('payest:pin-hmac:v1'),
  quoteHmac: deriveSubkey('payest:quote-confirm:v1'),
} as const

export const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url')
export const randomHex = (bytes: number): string => randomBytes(bytes).toString('hex')

/** AES-256-GCM envelope: k2.iv.tag.ciphertext (base64url), keyed by KEYS.bankEncryption. */
export function encrypt(plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', KEYS.bankEncryption, iv)
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return `k2.${[iv, c.getAuthTag(), ct].map((b) => b.toString('base64url')).join('.')}`
}

/** Decrypts k2.* envelopes (HKDF subkey) and falls back to legacy raw-key iv.tag.ct envelopes. */
export function decrypt(blob: string): string {
  if (blob.startsWith('k2.')) {
    const parts = blob.split('.')
    if (parts.length !== 4) throw new Error('Invalid encrypted payload')
    const iv = Buffer.from(parts[1], 'base64url')
    const tag = Buffer.from(parts[2], 'base64url')
    const ct = Buffer.from(parts[3], 'base64url')
    const d = createDecipheriv('aes-256-gcm', KEYS.bankEncryption, iv)
    d.setAuthTag(tag)
    return Buffer.concat([d.update(ct), d.final()]).toString('utf8')
  }
  const parts = blob.split('.')
  if (parts.length !== 3) throw new Error('Invalid encrypted payload')
  const [iv, tag, ct] = parts.map((p) => Buffer.from(p, 'base64url'))
  const d = createDecipheriv('aes-256-gcm', CONFIG.encryptionKey, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(ct), d.final()]).toString('utf8')
}

export function hmacHex(secret: string | Buffer, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('hex')
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

/* ---------------- portable async password / PIN hashing ---------------- */

const SCRYPT_N = 16384
const SCRYPT_R = 8
const SCRYPT_P = 1
const SCRYPT_KEYLEN = 64
const SCRYPT_SALT_BYTES = 16
const HEX_EVEN = /^(?:[0-9a-fA-F]{2})+$/
const DUMMY_SALT = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const DUMMY_KEY = Buffer.alloc(SCRYPT_KEYLEN)

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0
}

function scryptAsync(plain: string, salt: Buffer, keylen: number, opts: { N: number; r: number; p: number }): Promise<Buffer> {
  const maxmem = 128 * opts.N * opts.r * 2
  return new Promise((resolve, reject) => {
    scrypt(plain, salt, keylen, { N: opts.N, r: opts.r, p: opts.p, maxmem }, (err, derived) => {
      if (err) reject(err)
      else resolve(derived)
    })
  })
}

async function burnDummyScrypt(plain: string): Promise<void> {
  const derived = await scryptAsync(plain, DUMMY_SALT, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  timingSafeEqual(derived, DUMMY_KEY)
}

/** Portable async scrypt hash (`scrypt$16384$8$1$<saltHex>$<hashHex>`). Runs on both Node.js and Bun. */
export async function hashSecret(plain: string): Promise<string> {
  const salt = randomBytes(SCRYPT_SALT_BYTES)
  const derived = await scryptAsync(plain, salt, SCRYPT_KEYLEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P })
  return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString('hex')}$${derived.toString('hex')}`
}

/**
 * Constant-time secret verification with legacy `$argon2id$` support under Bun.
 * Always runs scrypt work when `stored` is null/empty/malformed to avoid timing leaks.
 */
export async function verifySecret(
  plain: string,
  stored: string | null | undefined,
): Promise<{ ok: boolean; needsRehash: boolean }> {
  if (stored && stored.startsWith('scrypt$')) {
    const parts = stored.split('$')
    if (parts.length === 6) {
      const N = Number(parts[1])
      const r = Number(parts[2])
      const p = Number(parts[3])
      const saltHex = parts[4]
      const hashHex = parts[5]
      if (
        Number.isInteger(N) && isPowerOfTwo(N) && N >= 1024 && N <= 131072 &&
        Number.isInteger(r) && r >= 1 && r <= 16 &&
        Number.isInteger(p) && p >= 1 && p <= 8 &&
        HEX_EVEN.test(saltHex) && HEX_EVEN.test(hashHex)
      ) {
        const salt = Buffer.from(saltHex, 'hex')
        const expected = Buffer.from(hashHex, 'hex')
        if (salt.length >= 8 && expected.length >= 16 && expected.length <= 128) {
          const derived = await scryptAsync(plain, salt, expected.length, { N, r, p })
          const ok = derived.length === expected.length && timingSafeEqual(derived, expected)
          return {
            ok,
            needsRehash: ok && (N !== SCRYPT_N || r !== SCRYPT_R || p !== SCRYPT_P || expected.length !== SCRYPT_KEYLEN),
          }
        }
      }
    }
    await burnDummyScrypt(plain)
    return { ok: false, needsRehash: false }
  }

  if (stored && stored.startsWith('$argon2id$')) {
    const bunVerify = (globalThis as { Bun?: { password?: { verify?: (p: string, h: string) => Promise<boolean> } } }).Bun?.password?.verify
    if (typeof bunVerify === 'function') {
      try {
        const ok = await bunVerify(plain, stored)
        return { ok, needsRehash: ok }
      } catch {
        await burnDummyScrypt(plain)
        return { ok: false, needsRehash: false }
      }
    }
    await burnDummyScrypt(plain)
    return { ok: false, needsRehash: false }
  }

  await burnDummyScrypt(plain)
  return { ok: false, needsRehash: false }
}

/* ---------------- sliding-window rate limiter ---------------- */

const MAX_BUCKETS = 50_000
const BUCKET_MAX_AGE_MS = 3_600_000
const buckets = new Map<string, number[]>()

function pruneBuckets(nowMs: number): void {
  for (const [k, v] of buckets) {
    if (v.every((t) => nowMs - t > BUCKET_MAX_AGE_MS)) buckets.delete(k)
  }
}

export function rateLimit(key: string, max: number, windowMs: number): { ok: boolean; retryAfterSec: number } {
  const nowMs = Date.now()
  if (!buckets.has(key) && buckets.size >= MAX_BUCKETS) {
    pruneBuckets(nowMs)
    if (buckets.size >= MAX_BUCKETS) {
      const toDrop = buckets.size - MAX_BUCKETS + 1
      let dropped = 0
      for (const k of buckets.keys()) {
        buckets.delete(k)
        if (++dropped >= toDrop) break
      }
    }
  }
  const hits = (buckets.get(key) ?? []).filter((t) => nowMs - t < windowMs)
  if (hits.length >= max) {
    buckets.set(key, hits)
    return { ok: false, retryAfterSec: Math.ceil((windowMs - (nowMs - hits[0])) / 1000) }
  }
  hits.push(nowMs)
  buckets.set(key, hits)
  return { ok: true, retryAfterSec: 0 }
}

export function clearRateLimits(): void {
  buckets.clear()
}

setInterval(() => pruneBuckets(Date.now()), 60_000).unref()

export const maskAccount = (n: string): string => (n.length > 4 ? `${'*'.repeat(n.length - 4)}${n.slice(-4)}` : n)
