/**
 * Server-side Firebase Authentication helpers using `jose` (zero `firebase-admin` dependency).
 * Verifies Google/Firebase ID tokens against Google's public JWKS and optionally mints custom tokens
 * when `FIREBASE_SERVICE_ACCOUNT_JSON` is configured.
 */
import { SignJWT, createRemoteJWKSet, importPKCS8, jwtVerify } from 'jose'
import { HttpError } from './auth'
import { CONFIG } from './config'
import { sha256 } from './security'

const FIREBASE_JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
const CUSTOM_TOKEN_AUDIENCE = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit'
const MAX_ID_TOKEN_LEN = 16_384
const AUTH_TIME_SKEW_SEC = 60

export interface VerifiedGoogleToken {
  sub: string
  email: string
  emailVerified: boolean
  name: string
  picture: string | null
  authTime: number
}

type VerifierFn = (token: string) => Promise<VerifiedGoogleToken>

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null
let testVerifier: VerifierFn | null = null
let cachedSigner: { hash: string; clientEmail: string; key: CryptoKey } | null = null

function getJwks(): ReturnType<typeof createRemoteJWKSet> {
  if (!jwks) jwks = createRemoteJWKSet(new URL(FIREBASE_JWKS_URL))
  return jwks
}

function firebaseProjectId(): string | null {
  const fromEnv = process.env.FIREBASE_PROJECT_ID || process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID
  const val = (fromEnv !== undefined ? fromEnv : (CONFIG.firebase.projectId ?? '')).trim()
  return val || null
}

/** True when a Firebase project ID is configured for verifying Google ID tokens. */
export function isFirebaseAuthEnabled(): boolean {
  return Boolean(firebaseProjectId())
}

/** Overrides token verification in unit tests to avoid external JWKS network calls. Pass `null` to reset. */
export function setFirebaseVerifierForTest(fn: VerifierFn | null): void {
  testVerifier = fn
}

function assertVerifiedClaims(claims: VerifiedGoogleToken): VerifiedGoogleToken {
  const sub = typeof claims.sub === 'string' ? claims.sub.trim() : ''
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : ''
  if (!sub || sub.length > 128 || !email || !email.includes('@')) {
    throw new HttpError(401, 'Invalid Google sign-in token')
  }
  const nowSec = Math.floor(Date.now() / 1000)
  if (typeof claims.authTime !== 'number' || !Number.isFinite(claims.authTime) || claims.authTime <= 0 || claims.authTime > nowSec + AUTH_TIME_SKEW_SEC) {
    throw new HttpError(401, 'Invalid Google sign-in token')
  }
  if (claims.emailVerified !== true) {
    throw new HttpError(403, 'Google account email must be verified')
  }
  const name = (typeof claims.name === 'string' ? claims.name.trim() : '') || email.split('@')[0] || 'Payest User'
  const picture = typeof claims.picture === 'string' && claims.picture.trim() ? claims.picture.trim() : null
  return { sub, email, emailVerified: true, name: name.slice(0, 80), picture, authTime: claims.authTime }
}

/** Verifies a Firebase ID token signature, issuer, audience, `auth_time`, and verified email status. */
export async function verifyFirebaseIdToken(idToken: string): Promise<VerifiedGoogleToken> {
  if (typeof idToken !== 'string' || idToken.trim().length < 10 || idToken.length > MAX_ID_TOKEN_LEN) {
    throw new HttpError(401, 'Invalid Google sign-in token')
  }
  const token = idToken.trim()

  if (testVerifier) {
    let result: VerifiedGoogleToken
    try {
      result = await testVerifier(token)
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(401, 'Invalid or expired Google sign-in token')
    }
    return assertVerifiedClaims(result)
  }

  const projectId = firebaseProjectId()
  if (!projectId) {
    throw new HttpError(503, 'Google sign-in is not configured')
  }

  let payload: Record<string, unknown>
  try {
    const verified = await jwtVerify(token, getJwks(), {
      issuer: `https://securetoken.google.com/${projectId}`,
      audience: projectId,
      algorithms: ['RS256'],
    })
    payload = verified.payload as Record<string, unknown>
  } catch {
    throw new HttpError(401, 'Invalid or expired Google sign-in token')
  }

  return assertVerifiedClaims({
    sub: typeof payload.sub === 'string' ? payload.sub : '',
    email: typeof payload.email === 'string' ? payload.email : '',
    emailVerified: payload.email_verified === true,
    name: typeof payload.name === 'string' ? payload.name : '',
    picture: typeof payload.picture === 'string' ? payload.picture : null,
    authTime: typeof payload.auth_time === 'number' ? payload.auth_time : 0,
  })
}

async function getCustomTokenSigner(): Promise<{ clientEmail: string; key: CryptoKey } | null> {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON ?? CONFIG.firebase.serviceAccountJson ?? '').trim()
  if (!raw) return null
  const hash = sha256(raw)
  if (cachedSigner && cachedSigner.hash === hash) {
    return { clientEmail: cachedSigner.clientEmail, key: cachedSigner.key }
  }
  try {
    const parsed = JSON.parse(raw) as { client_email?: unknown; private_key?: unknown }
    if (typeof parsed.client_email !== 'string' || !parsed.client_email.trim()) return null
    if (typeof parsed.private_key !== 'string' || !parsed.private_key.includes('PRIVATE KEY')) return null
    const pem = parsed.private_key.replace(/\\n/g, '\n')
    const key = await importPKCS8(pem, 'RS256')
    cachedSigner = { hash, clientEmail: parsed.client_email.trim(), key }
    return { clientEmail: cachedSigner.clientEmail, key }
  } catch {
    console.warn('[firebase] Invalid FIREBASE_SERVICE_ACCOUNT_JSON; skipping custom token minting')
    return null
  }
}

/**
 * Mints a Firebase custom auth JWT for federated accounts (e.g. SIWE).
 * Returns `null` when `FIREBASE_SERVICE_ACCOUNT_JSON` is not configured or invalid.
 */
export async function mintFirebaseCustomToken(uid: string, claims?: Record<string, unknown>): Promise<string | null> {
  const cleanUid = uid.trim()
  if (!cleanUid || cleanUid.length > 128) return null
  const signer = await getCustomTokenSigner()
  if (!signer) return null
  try {
    const body: Record<string, unknown> = { uid: cleanUid }
    if (claims && Object.keys(claims).length > 0) body.claims = claims
    return await new SignJWT(body)
      .setProtectedHeader({ alg: 'RS256' })
      .setIssuer(signer.clientEmail)
      .setSubject(signer.clientEmail)
      .setAudience(CUSTOM_TOKEN_AUDIENCE)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(signer.key)
  } catch {
    console.warn('[firebase] Failed to sign Firebase custom token')
    return null
  }
}
