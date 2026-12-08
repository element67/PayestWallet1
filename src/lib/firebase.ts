/**
 * Lazy client-side Firebase Authentication helper (Google popup + optional SIWE custom token sync).
 * Reads `NEXT_PUBLIC_FIREBASE_*` statically so Next.js inlines them in client bundles.
 * Never initializes Firebase or throws at import time when unconfigured.
 */
import { getApp, getApps, initializeApp, type FirebaseApp } from 'firebase/app'
import {
  GoogleAuthProvider,
  getAuth,
  signInWithCustomToken,
  signInWithPopup,
  signOut,
  type Auth,
} from 'firebase/auth'

const FIREBASE_CONFIG = {
  apiKey: (process.env.NEXT_PUBLIC_FIREBASE_API_KEY ?? '').trim(),
  authDomain: (process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN ?? '').trim(),
  projectId: (process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID ?? '').trim(),
}

/** True when all required public Firebase Auth variables are present in the client build. */
export function isFirebaseConfigured(): boolean {
  return Boolean(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.authDomain && FIREBASE_CONFIG.projectId)
}

function getFirebaseApp(): FirebaseApp {
  if (!isFirebaseConfigured()) {
    throw new Error('Google sign-in is not configured in this environment.')
  }
  return getApps().length > 0 ? getApp() : initializeApp(FIREBASE_CONFIG)
}

function getFirebaseAuth(): Auth {
  return getAuth(getFirebaseApp())
}

function readFirebaseErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code
  }
  return ''
}

/** Opens the Google sign-in popup and returns a fresh Firebase ID token for `POST /api/auth/google`. */
export async function signInWithGooglePopup(): Promise<string> {
  const auth = getFirebaseAuth()
  const provider = new GoogleAuthProvider()
  provider.setCustomParameters({ prompt: 'select_account' })
  try {
    const cred = await signInWithPopup(auth, provider)
    return await cred.user.getIdToken(true)
  } catch (err) {
    const code = readFirebaseErrorCode(err)
    if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
      throw new Error('Google sign-in was cancelled.')
    }
    if (code === 'auth/popup-blocked') {
      throw new Error('Pop-up was blocked by your browser. Allow pop-ups and try again.')
    }
    throw err instanceof Error ? err : new Error('Could not complete Google sign-in.')
  }
}

/** Signs the client Firebase SDK in with a server-minted custom token (no-op when Firebase is unconfigured). */
export async function signInFirebaseCustomToken(customToken: string): Promise<void> {
  if (!customToken || !isFirebaseConfigured()) return
  await signInWithCustomToken(getFirebaseAuth(), customToken)
}

/** Signs out of the client Firebase SDK if it was initialized (safe no-op otherwise). */
export async function signOutFirebase(): Promise<void> {
  if (!isFirebaseConfigured() || getApps().length === 0) return
  await signOut(getAuth(getApp()))
}
