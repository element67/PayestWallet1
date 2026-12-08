/**
 * Security audit tests for Wave 2C authentication overhaul:
 * - Portable async scrypt password/PIN hashing & constant-time null-hash path
 * - Firebase Google ID token login, email linking, unverified rejection, ADMIN_GOOGLE_EMAILS founder promotion
 * - Sign-In with Ethereum (EIP-4361) verification, single-use nonce replay rejection, domain & signature checks
 * - SIWE wallet linking/unlinking & sole-auth-method lockout protection
 * - HttpOnly session cookies, SameSite CSRF checks (Sec-Fetch-Site), cookie logout clearing
 * - 5-tier RBAC hierarchy & shorter 2h staff session TTL
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { privateKeyToAccount } from 'viem/accounts'
import { createSiweMessage } from 'viem/siwe'
import '../../server/routes'
import '../../server/settings'
import {
  ROLE_RANK,
  ROLES,
  createSession,
  googleLogin,
  hasRole,
  isStaff,
  register,
  sessionTtlForRole,
  type Role,
} from '../../server/auth'
import { CONFIG } from '../../server/config'
import { get, now, run, uid } from '../../server/db'
import { setFirebaseVerifierForTest, type VerifiedGoogleToken } from '../../server/firebase'
import { SESSION_COOKIE, handle, route } from '../../server/http'
import { hashSecret, sha256, verifySecret } from '../../server/security'
import { updateProfile } from '../../server/settings'

// Register dedicated test-only RBAC routes for checking mid-tier roles without depending on external route modules.
route('GET', '/api/test-rbac/support', 'support', () => ({ ok: true, tier: 'support' }))
route('GET', '/api/test-rbac/ops', 'ops', () => ({ ok: true, tier: 'ops' }))
route('GET', '/api/test-rbac/admin', 'admin', () => ({ ok: true, tier: 'admin' }))
route('GET', '/api/test-rbac/founder', 'founder', () => ({ ok: true, tier: 'founder' }))

const randIp = () => `198.51.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`

async function rawApi(
  method: string,
  path: string,
  opts: {
    body?: unknown
    headers?: Record<string, string>
    cookie?: string
    token?: string
    host?: string
    protocol?: 'http' | 'https'
    ip?: string
  } = {},
) {
  const host = opts.host ?? 'localhost:5173'
  const protocol = opts.protocol ?? 'http'
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    host,
    ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...(opts.headers ?? {}),
  }
  const req = new Request(`${protocol}://${host}${path}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
  const res = await handle(req, opts.ip ?? randIp())
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, json, headers: res.headers, setCookie: res.headers.get('set-cookie') }
}

function extractCookiePair(setCookie: string | null): string {
  if (!setCookie) return ''
  return setCookie.split(';')[0]?.trim() ?? ''
}

// Deterministic throwaway private keys (Anvil/Hardhat standard test keys — zero real value).
const WALLET_A = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
const WALLET_B = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const WALLET_C = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a')

async function signSiweFor(
  account: ReturnType<typeof privateKeyToAccount>,
  opts: { domain?: string; nonce?: string; chainId?: number; statement?: string; expirationTime?: Date } = {},
) {
  const domain = opts.domain ?? 'localhost:5173'
  let nonce = opts.nonce
  if (!nonce) {
    const r = await rawApi('GET', '/api/auth/siwe/nonce', { host: domain })
    expect(r.status).toBe(200)
    nonce = String(r.json.nonce)
  }
  const message = createSiweMessage({
    address: account.address,
    chainId: opts.chainId ?? 5042002,
    domain,
    nonce,
    uri: `http://${domain}`,
    version: '1',
    statement: opts.statement ?? 'Sign in to Payest Wallet (Sandbox).',
    issuedAt: new Date(),
    expirationTime: opts.expirationTime,
  })
  const signature = await account.signMessage({ message })
  return { message, signature, nonce }
}

afterEach(() => {
  setFirebaseVerifierForTest(null)
  delete process.env.ADMIN_GOOGLE_EMAILS
  delete process.env.SIWE_DOMAIN
})

describe('Password hashing (portable async scrypt)', () => {
  test('round-trips valid secret, rejects wrong secret, handles null/malformed hash safely', async () => {
    const hashed = await hashSecret('correct-horse-battery-staple')
    expect(hashed.startsWith('scrypt$')).toBe(true)

    const good = await verifySecret('correct-horse-battery-staple', hashed)
    expect(good).toEqual({ ok: true, needsRehash: false })

    const wrong = await verifySecret('wrong-password-attempt', hashed)
    expect(wrong).toEqual({ ok: false, needsRehash: false })

    const missing = await verifySecret('any-password', null)
    expect(missing).toEqual({ ok: false, needsRehash: false })

    const malformed = await verifySecret('any-password', 'scrypt$bad$format')
    expect(malformed).toEqual({ ok: false, needsRehash: false })
  })
})

describe('Firebase Google sign-in', () => {
  const mockToken = (overrides: Partial<VerifiedGoogleToken>): VerifiedGoogleToken => ({
    sub: `goog_${uid('sub')}`,
    email: `${uid('g')}@gmail.example`,
    emailVerified: true,
    name: 'Ada Lovelace',
    picture: null,
    authTime: Math.floor(Date.now() / 1000) - 5,
    ...overrides,
  })

  test('creates a new passwordless user with role user and sets HttpOnly session cookie', async () => {
    const claims = mockToken({ email: `new_${uid('g')}@gmail.example`, name: 'Chidi Okafor' })
    setFirebaseVerifierForTest(async () => claims)

    const res = await rawApi('POST', '/api/auth/google', {
      body: { idToken: 'valid-mock-firebase-token-123456' },
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(res.status).toBe(200)
    const user = res.json.user as { id: string; email: string; role: string; name: string }
    expect(user.email).toBe(claims.email)
    expect(user.role).toBe('user')
    expect(user.name).toBe('Chidi Okafor')
    expect(res.json.token).toBeUndefined()
    expect(res.setCookie).toContain(`${SESSION_COOKIE}=`)
    expect(res.setCookie).toContain('HttpOnly')
    expect(res.setCookie).toContain('SameSite=Lax')

    const row = await get<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id=?', user.id)
    expect(row?.password_hash).toBeNull()

    const ident = await get<{ provider: string; subject: string }>(
      'SELECT provider, subject FROM user_identities WHERE user_id=?',
      user.id,
    )
    expect(ident).toEqual({ provider: 'google', subject: claims.sub })
  })

  test('links to existing password user when verified email matches', async () => {
    const email = `link_${uid('g')}@gmail.example`
    const existing = await register(email, 'Existing User', 'super-secret-passphrase')
    const claims = mockToken({ email })
    setFirebaseVerifierForTest(async () => claims)

    const loggedIn = await googleLogin('valid-mock-firebase-token-link')
    expect(loggedIn.id).toBe(existing.id)

    const ident = await get<{ user_id: string }>(
      'SELECT user_id FROM user_identities WHERE provider=? AND subject=?',
      'google',
      claims.sub,
    )
    expect(ident?.user_id).toBe(existing.id)
  })

  test('rejects unverified Google email with 403', async () => {
    setFirebaseVerifierForTest(async () => mockToken({ emailVerified: false }))
    const res = await rawApi('POST', '/api/auth/google', {
      body: { idToken: 'unverified-mock-firebase-token' },
    })
    expect(res.status).toBe(403)
  })

  test('rejects invalid Google ID token with 401', async () => {
    setFirebaseVerifierForTest(async () => {
      throw new Error('signature verification failed')
    })
    const res = await rawApi('POST', '/api/auth/google', {
      body: { idToken: 'bad-mock-firebase-token-xyz' },
    })
    expect(res.status).toBe(401)
  })

  test('auto-grants founder role when email is in ADMIN_GOOGLE_EMAILS', async () => {
    const adminEmail = `boss_${uid('g')}@payest.example`
    process.env.ADMIN_GOOGLE_EMAILS = `other@payest.example, ${adminEmail.toUpperCase()} `
    setFirebaseVerifierForTest(async () => mockToken({ email: adminEmail }))

    const res = await rawApi('POST', '/api/auth/google', {
      body: { idToken: 'admin-mock-firebase-token-123' },
    })
    expect(res.status).toBe(200)
    expect((res.json.user as { role: string }).role).toBe('founder')
  })

  test('public password registration always assigns role user', async () => {
    const email = `pub_${uid('r')}@payest.example`
    process.env.FOUNDER_EMAIL = email
    const u = await register(email, 'Not Founder', 'very-strong-password-123')
    delete process.env.FOUNDER_EMAIL
    expect(u.role).toBe('user')
  })
})

describe('Sign-In with Ethereum (EIP-4361)', () => {
  test('valid signature creates passwordless user with null email and rejects nonce replay', async () => {
    const signed = await signSiweFor(WALLET_A, { domain: 'localhost:5173' })

    const first = await rawApi('POST', '/api/auth/siwe/verify', {
      host: 'localhost:5173',
      body: { message: signed.message, signature: signed.signature },
    })
    expect(first.status).toBe(200)
    const user = first.json.user as { id: string; email: string | null; role: string }
    expect(user.email).toBeNull()
    expect(user.role).toBe('user')
    expect(first.json.address).toBe(WALLET_A.address)
    expect(first.json.firebaseCustomToken).toBeNull()
    expect(first.setCookie).toContain(`${SESSION_COOKIE}=`)
    expect(first.setCookie).toContain('HttpOnly')

    // Replaying the exact same message/nonce must fail with 401.
    const replay = await rawApi('POST', '/api/auth/siwe/verify', {
      host: 'localhost:5173',
      body: { message: signed.message, signature: signed.signature },
    })
    expect(replay.status).toBe(401)

    // Signing in a second time with a fresh nonce returns the same user.
    const secondSigned = await signSiweFor(WALLET_A, { domain: 'localhost:5173' })
    const second = await rawApi('POST', '/api/auth/siwe/verify', {
      host: 'localhost:5173',
      body: { message: secondSigned.message, signature: secondSigned.signature },
    })
    expect(second.status).toBe(200)
    expect((second.json.user as { id: string }).id).toBe(user.id)

    // SIWE-only user with null email can attach an initial email in profile without a password.
    const dbUser = (await get('SELECT * FROM users WHERE id=?', user.id)) as Parameters<typeof updateProfile>[0]
    const initialEmail = `siwe_${uid('u')}@wallet.example`
    const updated = await updateProfile(dbUser, { fullName: 'Wallet Owner', email: initialEmail, phone: null })
    expect(updated.profile.email).toBe(initialEmail)
  })

  test('rejects wrong domain with 401', async () => {
    const signed = await signSiweFor(WALLET_B, { domain: 'evil.example' })
    const res = await rawApi('POST', '/api/auth/siwe/verify', {
      host: 'localhost:5173',
      body: { message: signed.message, signature: signed.signature },
    })
    expect(res.status).toBe(401)
  })

  test('rejects forged/bad signature with 401', async () => {
    const nonceRes = await rawApi('GET', '/api/auth/siwe/nonce', { host: 'localhost:5173' })
    const nonce = String(nonceRes.json.nonce)
    // Message claims WALLET_A, but is signed by WALLET_B.
    const message = createSiweMessage({
      address: WALLET_A.address,
      chainId: 5042002,
      domain: 'localhost:5173',
      nonce,
      uri: 'http://localhost:5173',
      version: '1',
      statement: 'Sign in to Payest Wallet (Sandbox).',
      issuedAt: new Date(),
    })
    const wrongSig = await WALLET_B.signMessage({ message })
    const res = await rawApi('POST', '/api/auth/siwe/verify', {
      host: 'localhost:5173',
      body: { message, signature: wrongSig },
    })
    expect(res.status).toBe(401)
  })
})

describe('SIWE wallet linking & unlinking', () => {
  test('links wallet, blocks theft by second user (409), blocks unlinking sole method (400), succeeds with password', async () => {
    // Wallet C starts as a SIWE-only user (sole sign-in method).
    const siweC = await signSiweFor(WALLET_C, { domain: 'localhost:5173' })
    const loginC = await rawApi('POST', '/api/auth/siwe/verify', {
      host: 'localhost:5173',
      body: { message: siweC.message, signature: siweC.signature },
    })
    expect(loginC.status).toBe(200)
    const cookieC = extractCookiePair(loginC.setCookie)

    // Unlinking the sole sign-in method must return 400.
    const unlinkSole = await rawApi('DELETE', `/api/auth/siwe/link/${WALLET_C.address}`, {
      cookie: cookieC,
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(unlinkSole.status).toBe(400)

    // Password user A links WALLET_B.
    const userA = await register(`link_a_${uid('u')}@test.example`, 'User A', 'password-alpha-123')
    const tokenA = await createSession(userA.id, '10.0.0.1', 'bun-test', 'password')
    const linkMsgB = await signSiweFor(WALLET_B, { domain: 'localhost:5173' })
    const linked = await rawApi('POST', '/api/auth/siwe/link', {
      host: 'localhost:5173',
      token: tokenA,
      body: { message: linkMsgB.message, signature: linkMsgB.signature },
    })
    expect(linked.status).toBe(200)
    expect(linked.json.address).toBe(WALLET_B.address)

    // User B attempting to steal WALLET_B gets 409 Conflict.
    const userB = await register(`link_b_${uid('u')}@test.example`, 'User B', 'password-beta-123')
    const tokenB = await createSession(userB.id, '10.0.0.1', 'bun-test', 'password')
    const stealMsgB = await signSiweFor(WALLET_B, { domain: 'localhost:5173' })
    const stolen = await rawApi('POST', '/api/auth/siwe/link', {
      host: 'localhost:5173',
      token: tokenB,
      body: { message: stealMsgB.message, signature: stealMsgB.signature },
    })
    expect(stolen.status).toBe(409)

    // Listing identities shows password + linked Ethereum wallet.
    const listRes = await rawApi('GET', '/api/auth/identities', { token: tokenA })
    expect(listRes.status).toBe(200)
    expect(listRes.json.hasPassword).toBe(true)
    const idents = listRes.json.identities as { provider: string; subject: string }[]
    expect(idents.some((i) => i.provider === 'siwe' && i.subject === WALLET_B.address)).toBe(true)

    // User A has a password, so unlinking WALLET_B succeeds.
    const unlinked = await rawApi('DELETE', `/api/auth/siwe/link/${WALLET_B.address}`, { token: tokenA })
    expect(unlinked.status).toBe(200)
  })
})

describe('HttpOnly session cookies & CSRF protection', () => {
  test('cookie authenticates /api/me, blocks cross-site POST (403), allows same-origin POST, clears cookie on logout', async () => {
    const email = `cookie_${uid('u')}@test.example`
    const reg = await rawApi('POST', '/api/auth/register', {
      body: { email, name: 'Cookie Tester', password: 'cookie-password-1234' },
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(reg.status).toBe(200)
    expect(reg.setCookie).toContain(`${SESSION_COOKIE}=`)
    expect(reg.setCookie).toContain('HttpOnly')
    expect(reg.setCookie).toContain('SameSite=Lax')
    expect(reg.setCookie).not.toContain('; Secure')

    const cookie = extractCookiePair(reg.setCookie)
    expect(cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true)

    // GET /api/me authenticates via cookie.
    const me = await rawApi('GET', '/api/me', { cookie })
    expect(me.status).toBe(200)
    expect((me.json.user as { email: string }).email).toBe(email)

    // Cross-site state-changing request with cookie is rejected with 403 CSRF error.
    const csrf = await rawApi('POST', '/api/notifications/read', {
      cookie,
      headers: { 'sec-fetch-site': 'cross-site' },
    })
    expect(csrf.status).toBe(403)

    // Same-origin state-changing request with cookie succeeds.
    const okPost = await rawApi('POST', '/api/notifications/read', {
      cookie,
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(okPost.status).toBe(200)

    // Rotation issues a new HttpOnly cookie and invalidates the old one.
    const rotated = await rawApi('POST', '/api/auth/rotate', {
      cookie,
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(rotated.status).toBe(200)
    const newCookie = extractCookiePair(rotated.setCookie)
    expect(newCookie).not.toBe(cookie)
    expect((await rawApi('GET', '/api/me', { cookie })).status).toBe(401)
    expect((await rawApi('GET', '/api/me', { cookie: newCookie })).status).toBe(200)

    // Logout destroys session and sends Max-Age=0 clear cookie.
    const out = await rawApi('POST', '/api/auth/logout', {
      cookie: newCookie,
      headers: { 'sec-fetch-site': 'same-origin' },
    })
    expect(out.status).toBe(200)
    expect(out.setCookie).toContain(`${SESSION_COOKIE}=;`)
    expect(out.setCookie).toContain('Max-Age=0')
    expect((await rawApi('GET', '/api/me', { cookie: newCookie })).status).toBe(401)
  })

  test('HTTPS requests set Secure flag on session cookie', async () => {
    const email = `https_${uid('u')}@test.example`
    const reg = await rawApi('POST', '/api/auth/register', {
      protocol: 'https',
      host: 'app.payest.example',
      body: { email, name: 'TLS User', password: 'https-password-1234' },
    })
    expect(reg.status).toBe(200)
    expect(reg.setCookie).toContain('; Secure')
  })
})

describe('Hierarchical RBAC & staff session TTL', () => {
  test('role ranks are strictly ordered and staff sessions expire in 2h vs 12h for users', async () => {
    expect(ROLES).toEqual(['user', 'support', 'ops', 'admin', 'founder'])
    expect(ROLE_RANK.user).toBeLessThan(ROLE_RANK.support)
    expect(ROLE_RANK.support).toBeLessThan(ROLE_RANK.ops)
    expect(ROLE_RANK.ops).toBeLessThan(ROLE_RANK.admin)
    expect(ROLE_RANK.admin).toBeLessThan(ROLE_RANK.founder)

    expect(isStaff({ role: 'user' })).toBe(false)
    expect(isStaff({ role: 'support' })).toBe(true)
    expect(hasRole({ role: 'ops' }, 'support')).toBe(true)
    expect(hasRole({ role: 'ops' }, 'admin')).toBe(false)

    expect(sessionTtlForRole('user')).toBe(CONFIG.sessionTtlMs)
    expect(sessionTtlForRole('support')).toBe(CONFIG.adminSessionTtlMs)
    expect(sessionTtlForRole('ops')).toBe(CONFIG.adminSessionTtlMs)
    expect(sessionTtlForRole('admin')).toBe(CONFIG.adminSessionTtlMs)
    expect(sessionTtlForRole('founder')).toBe(CONFIG.adminSessionTtlMs)

    const tokens: Record<Role, string> = {} as Record<Role, string>
    for (const role of ROLES) {
      const id = uid('usr')
      await run(
        'INSERT INTO users(id,email,name,password_hash,role,kyc_tier,created_at) VALUES (?,?,?,NULL,?,1,?)',
        id,
        `${role}_${id}@test.example`,
        role,
        role,
        now(),
      )
      const before = now()
      const tok = await createSession(id, '10.0.0.1', 'bun-test', 'password')
      tokens[role] = tok
      const sess = await get<{ expires_at: number; auth_method: string }>(
        'SELECT expires_at, auth_method FROM sessions WHERE token_hash=?',
        sha256(tok),
      )
      expect(sess?.auth_method).toBe('password')
      const expectedTtl = role === 'user' ? 12 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000
      expect(Math.abs((sess!.expires_at - before) - expectedTtl)).toBeLessThan(5_000)
    }

    // Verify route enforcement matrix across support / ops / admin / founder.
    const endpoints: { path: string; min: Role }[] = [
      { path: '/api/test-rbac/support', min: 'support' },
      { path: '/api/test-rbac/ops', min: 'ops' },
      { path: '/api/test-rbac/admin', min: 'admin' },
      { path: '/api/test-rbac/founder', min: 'founder' },
    ]
    for (const role of ROLES) {
      for (const ep of endpoints) {
        const res = await rawApi('GET', ep.path, { token: tokens[role] })
        const expectedStatus = ROLE_RANK[role] >= ROLE_RANK[ep.min] ? 200 : 403
        expect(res.status).toBe(expectedStatus)
      }
    }
  })
})
