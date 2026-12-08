/** Sessions, RBAC, password/Google/SIWE auth, and the development preview sign-in (sandbox only). */
import { getAddress, isAddress } from 'viem'
import { CONFIG } from './config'
import { all, audit, get, now, run, tx, uid } from './db'
import { mintFirebaseCustomToken, verifyFirebaseIdToken } from './firebase'
import { trackDevice } from './naira/devices'
import { hashSecret, randomToken, sha256, verifySecret } from './security'
import { consumeSiweMessage } from './siwe'

export type Role = 'user' | 'support' | 'ops' | 'admin' | 'founder'
export type AuthMethod = 'password' | 'google' | 'siwe' | 'dev'

export const ROLES: readonly Role[] = ['user', 'support', 'ops', 'admin', 'founder']
export const ROLE_RANK: Record<Role, number> = { user: 0, support: 1, ops: 2, admin: 3, founder: 4 }

export const hasRole = (user: Pick<User, 'role'> | null | undefined, min: Role): boolean =>
  Boolean(user && (ROLE_RANK[user.role] ?? 0) >= ROLE_RANK[min])

export const isStaff = (user: Pick<User, 'role'> | null | undefined): boolean => hasRole(user, 'support')

export const sessionTtlForRole = (role: Role): number =>
  (ROLE_RANK[role] ?? 0) >= ROLE_RANK.support ? CONFIG.adminSessionTtlMs : CONFIG.sessionTtlMs

export interface User {
  id: string
  email: string | null
  name: string
  role: Role
  kyc_tier: number
  status: string
  dev_preview: number
  created_at: number
  username?: string | null
  phone?: string | null
  display_currency?: 'USD' | 'NGN'
}

export interface UserIdentityView {
  id: string
  provider: string
  subject: string
  email: string | null
  createdAt: number
}

export class HttpError extends Error {
  constructor(public status: number, message: string, public extra?: Record<string, unknown>) {
    super(message)
  }
}

function isAdminGoogleEmail(email: string): boolean {
  const lower = email.trim().toLowerCase()
  if (!lower) return false
  const raw = process.env.ADMIN_GOOGLE_EMAILS
  if (raw !== undefined) {
    return raw
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .includes(lower)
  }
  return CONFIG.adminGoogleEmails.has(lower)
}

function shortAddress(address: string): string {
  return `${address.slice(0, 6)}...${address.slice(-4)}`
}

export async function createSession(
  userId: string,
  ip: string,
  userAgent = '',
  authMethod: AuthMethod = 'password',
): Promise<string> {
  const u = await get<{ role: Role }>('SELECT role FROM users WHERE id=?', userId)
  const ttlMs = sessionTtlForRole(u?.role ?? 'user')
  const token = randomToken(32)
  const t = now()
  const fp = await trackDevice(userId, userAgent, ip)
  await run(
    'INSERT INTO sessions(token_hash, user_id, expires_at, created_at, ip, device_fp, user_agent, auth_method) VALUES (?,?,?,?,?,?,?,?)',
    sha256(token),
    userId,
    t + ttlMs,
    t,
    ip,
    fp,
    userAgent.slice(0, 200),
    authMethod,
  )
  await run('UPDATE users SET last_login_at=? WHERE id=?', t, userId)
  return token
}

/** Token rotation: the old token stops working the moment the new one is issued. */
export async function rotateSession(oldToken: string, ip: string): Promise<string | null> {
  const oldHash = sha256(oldToken)
  const t = now()
  return await tx(async () => {
    const row = await get<{
      user_id: string
      device_fp: string | null
      user_agent: string | null
      auth_method: string | null
      expires_at: number
    }>('SELECT user_id, device_fp, user_agent, auth_method, expires_at FROM sessions WHERE token_hash=?', oldHash)
    if (!row || row.expires_at < t) return null
    const u = await get<{ role: Role; status: string }>('SELECT role, status FROM users WHERE id=?', row.user_id)
    const del = await run('DELETE FROM sessions WHERE token_hash=?', oldHash)
    if (del.changes !== 1) return null
    if (!u || u.status !== 'active') return null
    const token = randomToken(32)
    const ttlMs = sessionTtlForRole(u.role)
    await run(
      'INSERT INTO sessions(token_hash, user_id, expires_at, created_at, ip, device_fp, user_agent, auth_method) VALUES (?,?,?,?,?,?,?,?)',
      sha256(token),
      row.user_id,
      t + ttlMs,
      t,
      ip,
      row.device_fp,
      row.user_agent,
      row.auth_method || 'password',
    )
    return token
  })
}

export async function userFromToken(token: string | null): Promise<User | null> {
  if (!token) return null
  const row = await get<User & { expires_at: number }>(
    'SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?',
    sha256(token),
  )
  if (!row) return null
  if (row.expires_at < now()) {
    await run('DELETE FROM sessions WHERE token_hash=?', sha256(token))
    return null
  }
  if (row.status !== 'active') return null
  return row
}

export const destroySession = async (token: string) => await run('DELETE FROM sessions WHERE token_hash=?', sha256(token))

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

/** Public self-registration always creates a `user` account; staff roles come from `admin:promote` or verified `ADMIN_GOOGLE_EMAILS`. */
export async function register(email: string, name: string, password: string): Promise<User> {
  const normalized = email.trim().toLowerCase()
  if (!EMAIL.test(normalized)) throw new HttpError(400, 'Enter a valid email address')
  if (password.length < 10) throw new HttpError(400, 'Password must be at least 10 characters')
  if (await get('SELECT 1 FROM users WHERE email=?', normalized)) {
    throw new HttpError(409, 'An account with this email already exists')
  }
  const id = uid('usr')
  const hash = await hashSecret(password)
  await run(
    'INSERT INTO users(id,email,name,password_hash,role,kyc_tier,created_at) VALUES (?,?,?,?,?,1,?)',
    id,
    normalized,
    name.trim().slice(0, 80),
    hash,
    'user',
    now(),
  )
  await audit(id, 'user.register', id)
  return (await get<User>('SELECT * FROM users WHERE id=?', id)) as User
}

export async function login(email: string, password: string): Promise<User> {
  const id = email.trim().toLowerCase()
  const row = await get<User & { password_hash: string | null }>(
    id.includes('@') ? 'SELECT * FROM users WHERE email=?' : 'SELECT * FROM users WHERE username=?',
    id,
  )
  // Always run scrypt verification even when the account or password hash is absent (constant-time resistance).
  const { ok, needsRehash } = await verifySecret(password, row?.password_hash)
  if (!row || !ok || row.status !== 'active') throw new HttpError(401, 'Invalid email or password')
  if (needsRehash) {
    try {
      await run('UPDATE users SET password_hash=? WHERE id=?', await hashSecret(password), row.id)
    } catch {
      // Do not fail a valid sign-in if the opportunistic hash upgrade cannot be persisted.
    }
  }
  return row
}

/** Verifies a Firebase Google ID token, signs in or links by verified email, or provisions a passwordless account. */
export async function googleLogin(idToken: string): Promise<User> {
  const verified = await verifyFirebaseIdToken(idToken)
  const email = verified.email.trim().toLowerCase()
  const shouldPromoteFounder = isAdminGoogleEmail(email)
  const t = now()

  return await tx(async () => {
    const existingIdentity = await get<{ id: string; user_id: string; email: string | null }>(
      'SELECT id, user_id, email FROM user_identities WHERE provider=? AND subject=?',
      'google',
      verified.sub,
    )
    if (existingIdentity) {
      const u = await get<User>('SELECT * FROM users WHERE id=?', existingIdentity.user_id)
      if (!u || u.status !== 'active') throw new HttpError(403, 'This account is suspended')
      if (existingIdentity.email !== email) {
        await run('UPDATE user_identities SET email=?, verified_at=? WHERE id=?', email, t, existingIdentity.id)
      }
      if (shouldPromoteFounder && u.role !== 'founder') {
        await run("UPDATE users SET role='founder' WHERE id=?", u.id)
        await audit(u.id, 'auth.role_promoted_google', u.id, { role: u.role }, { role: 'founder', email })
        return (await get<User>('SELECT * FROM users WHERE id=?', u.id)) as User
      }
      return u
    }

    // Safe to link by email because `verifyFirebaseIdToken` requires `email_verified === true`.
    const byEmail = await get<User>('SELECT * FROM users WHERE lower(email)=?', email)
    if (byEmail) {
      if (byEmail.status !== 'active') throw new HttpError(403, 'This account is suspended')
      await run(
        'INSERT INTO user_identities(id, user_id, provider, subject, email, verified_at, created_at) VALUES (?,?,?,?,?,?,?)',
        uid('idn'),
        byEmail.id,
        'google',
        verified.sub,
        email,
        t,
        t,
      )
      await audit(byEmail.id, 'auth.google_linked', byEmail.id, undefined, { email })
      if (shouldPromoteFounder && byEmail.role !== 'founder') {
        await run("UPDATE users SET role='founder' WHERE id=?", byEmail.id)
        await audit(byEmail.id, 'auth.role_promoted_google', byEmail.id, { role: byEmail.role }, { role: 'founder', email })
      }
      return (await get<User>('SELECT * FROM users WHERE id=?', byEmail.id)) as User
    }

    const id = uid('usr')
    const role: Role = shouldPromoteFounder ? 'founder' : 'user'
    const kycTier = role === 'founder' ? 2 : 1
    await run(
      'INSERT INTO users(id,email,name,password_hash,role,kyc_tier,created_at) VALUES (?,?,?,NULL,?,?,?)',
      id,
      email,
      verified.name,
      role,
      kycTier,
      t,
    )
    await run(
      'INSERT INTO user_identities(id, user_id, provider, subject, email, verified_at, created_at) VALUES (?,?,?,?,?,?,?)',
      uid('idn'),
      id,
      'google',
      verified.sub,
      email,
      t,
      t,
    )
    await audit(id, 'user.register_google', id, undefined, { email, role })
    return (await get<User>('SELECT * FROM users WHERE id=?', id)) as User
  })
}

/** Verifies a Sign-In with Ethereum message, signs in or creates a passwordless wallet user, and optionally mints a Firebase custom token. */
export async function siweLogin(input: {
  message: string
  signature: string
  expectedDomain: string
}): Promise<{ user: User; address: string; firebaseCustomToken: string | null }> {
  const { address } = await consumeSiweMessage(input)
  const addrLower = address.toLowerCase()
  const t = now()

  const user = await tx(async () => {
    const existing = await get<{ user_id: string }>(
      'SELECT user_id FROM user_identities WHERE provider=? AND subject=?',
      'siwe',
      addrLower,
    )
    if (existing) {
      const u = await get<User>('SELECT * FROM users WHERE id=?', existing.user_id)
      if (!u || u.status !== 'active') throw new HttpError(403, 'This account is suspended')
      return u
    }

    const id = uid('usr')
    await run(
      'INSERT INTO users(id,email,name,password_hash,role,kyc_tier,created_at) VALUES (?,NULL,?,NULL,?,1,?)',
      id,
      shortAddress(address),
      'user',
      t,
    )
    await run(
      'INSERT INTO user_identities(id, user_id, provider, subject, email, verified_at, created_at) VALUES (?,?,?,?,NULL,?,?)',
      uid('idn'),
      id,
      'siwe',
      addrLower,
      t,
      t,
    )
    await audit(id, 'user.register_siwe', id, undefined, { address })
    return (await get<User>('SELECT * FROM users WHERE id=?', id)) as User
  })

  const firebaseCustomToken = await mintFirebaseCustomToken(`siwe:${addrLower}`, {
    walletAddress: address,
    userId: user.id,
  })

  return { user, address, firebaseCustomToken }
}

/** Links an Ethereum wallet to an existing signed-in user after verifying a fresh SIWE signature. */
export async function linkSiweWallet(
  userId: string,
  input: { message: string; signature: string; expectedDomain: string },
): Promise<{ address: string }> {
  const { address } = await consumeSiweMessage(input)
  const addrLower = address.toLowerCase()
  const t = now()

  await tx(async () => {
    const existing = await get<{ user_id: string }>(
      'SELECT user_id FROM user_identities WHERE provider=? AND subject=?',
      'siwe',
      addrLower,
    )
    if (existing) {
      if (existing.user_id !== userId) {
        throw new HttpError(409, 'This wallet is already linked to another account')
      }
      return
    }
    await run(
      'INSERT INTO user_identities(id, user_id, provider, subject, email, verified_at, created_at) VALUES (?,?,?,?,NULL,?,?)',
      uid('idn'),
      userId,
      'siwe',
      addrLower,
      t,
      t,
    )
    await audit(userId, 'auth.wallet_linked', userId, undefined, { address })
  })

  return { address }
}

/** Removes a linked Ethereum wallet unless it is the user's sole sign-in method. */
export async function unlinkSiweWallet(userId: string, address: string): Promise<void> {
  if (!isAddress(address)) throw new HttpError(400, 'Enter a valid Ethereum address')
  const checksum = getAddress(address)
  const addrLower = checksum.toLowerCase()

  await tx(async () => {
    const row = await get<{ id: string }>(
      'SELECT id FROM user_identities WHERE user_id=? AND provider=? AND subject=?',
      userId,
      'siwe',
      addrLower,
    )
    if (!row) throw new HttpError(404, 'Wallet is not linked to your account')
    const acct = await get<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id=?', userId)
    const countRow = await get<{ c: number }>('SELECT COUNT(*) AS c FROM user_identities WHERE user_id=?', userId)
    const totalIdentities = countRow?.c ?? 0
    if (!acct?.password_hash && totalIdentities <= 1) {
      throw new HttpError(400, 'Add another sign-in method before removing your only wallet')
    }
    await run('DELETE FROM user_identities WHERE id=? AND user_id=?', row.id, userId)
    await audit(userId, 'auth.wallet_unlinked', userId, { address: checksum })
  })
}

/** Lists linked sign-in identities and whether the user has a password configured. */
export async function listIdentities(userId: string): Promise<{ hasPassword: boolean; identities: UserIdentityView[] }> {
  const acct = await get<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id=?', userId)
  const rows = await all<{
    id: string
    provider: string
    subject: string
    email: string | null
    created_at: number
  }>('SELECT id, provider, subject, email, created_at FROM user_identities WHERE user_id=? ORDER BY created_at ASC', userId)
  return {
    hasPassword: Boolean(acct?.password_hash),
    identities: rows.map((r) => ({
      id: r.id,
      provider: r.provider,
      subject: r.provider === 'siwe' && isAddress(r.subject) ? getAddress(r.subject) : r.subject,
      email: r.email,
      createdAt: r.created_at,
    })),
  }
}

/** Development preview identities. Disabled unless DEV_PREVIEW=true and refused if real money is ever enabled. */
export async function devPreviewUser(role: 'user' | 'founder'): Promise<User> {
  if (!CONFIG.devPreview || CONFIG.realMoney) throw new HttpError(403, 'Development preview is disabled')
  const email = role === 'founder' ? 'preview-founder@dev.local' : 'preview-user@dev.local'
  let u = await get<User>('SELECT * FROM users WHERE email=?', email)
  if (!u) {
    const id = uid('usr')
    await run(
      'INSERT INTO users(id,email,name,password_hash,role,kyc_tier,dev_preview,created_at) VALUES (?,?,?,NULL,?,2,1,?)',
      id,
      email,
      role === 'founder' ? 'Preview Founder' : 'Preview User',
      role,
      now(),
    )
    // No starter balance: every new wallet starts at zero. Test funds come only from the founder's audited "Test credit".
    u = (await get<User>('SELECT * FROM users WHERE email=?', email)) as User
  }
  if (!u.username) {
    // Sandbox identities so internal transfers can be tried between the two preview accounts.
    await run(
      'UPDATE users SET username=?, phone=? WHERE id=? AND username IS NULL',
      role === 'founder' ? 'demo_founder' : 'demo_user',
      role === 'founder' ? '08000000002' : '08000000001',
      u.id,
    )
    u = (await get<User>('SELECT * FROM users WHERE id=?', u.id)) as User
  }
  return u
}

export const publicUser = (u: User) => ({
  id: u.id,
  email: u.email ?? null,
  name: u.name,
  role: u.role,
  kycTier: u.kyc_tier,
  devPreview: Boolean(u.dev_preview),
  username: u.username ?? null,
  phone: u.phone ?? null,
})
