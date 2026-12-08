import { useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { Wallet } from 'lucide-react'
import { api, type PublicUser } from '@/lib/api'
import { isFirebaseConfigured, signInWithGooglePopup } from '@/lib/firebase'
import { useSession } from '@/lib/session'
import { signInWithEthereum } from '@/lib/siwe'
import { Button, Card } from './ui'

type AuthResult = { user: PublicUser }

const GOOGLE_SETUP_ERROR =
  'Google sign-in needs Firebase config in .env (NEXT_PUBLIC_FIREBASE_API_KEY, NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN, NEXT_PUBLIC_FIREBASE_PROJECT_ID, FIREBASE_PROJECT_ID).'

function GoogleMark() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" className="shrink-0">
      <path
        fill="currentColor"
        d="M21.35 11.1h-9.18v2.98h5.27c-.23 1.48-1.72 4.34-5.27 4.34-3.17 0-5.76-2.62-5.76-5.85s2.59-5.85 5.76-5.85c1.81 0 3.02.77 3.71 1.43l2.53-2.44C16.79 4.19 14.69 3.3 12.17 3.3 7.21 3.3 3.2 7.31 3.2 12.27s4.01 8.97 8.97 8.97c5.18 0 8.61-3.64 8.61-8.77 0-.59-.06-1.04-.14-1.37z"
      />
    </svg>
  )
}

export function AuthScreen() {
  const { signIn, config } = useSession()
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const google = useMutation({
    mutationFn: async () => {
      const idToken = await signInWithGooglePopup()
      return await api<AuthResult>('/api/auth/google', { method: 'POST', body: { idToken } })
    },
    onMutate: () => setErrorMessage(null),
    onSuccess: (r) => signIn(r.user),
    onError: (e) => setErrorMessage(e.message),
  })

  const siwe = useMutation({
    mutationFn: () => signInWithEthereum(),
    onMutate: () => setErrorMessage(null),
    onSuccess: (r) => signIn(r.user),
    onError: (e) => setErrorMessage(e.message),
  })

  const busy = google.isPending || siwe.isPending

  const handleGoogleClick = () => {
    if (!isFirebaseConfigured() || config?.auth.google === false) {
      setErrorMessage(GOOGLE_SETUP_ERROR)
      return
    }
    google.mutate()
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center gap-5 px-5 py-8">
      <section>
        <div className="display plate text-xl">Payest Wallet</div>
        <h1 className="display mt-5 text-balance text-5xl leading-none sm:text-6xl">
          <span className="plate !block !rounded-3xl !px-5 !py-3">Crypto to Naira, without the P2P wait.</span>
        </h1>
        <p className="plate-sub mt-4 max-w-md !rounded-3xl !px-4 !py-3 text-pretty text-sm font-semibold">
          Send money, swap Naira to crypto, and crypto to Naira, as easily as sending a text.
        </p>
      </section>

      <div>
        <Card className="space-y-4 p-5">
          <div className="space-y-1">
            <h2 className="display text-xl text-ink">Sign in to your wallet</h2>
            <p className="text-sm text-subtle">Continue with your Google account or connect an Ethereum wallet.</p>
          </div>

          <div className="space-y-2.5">
            <Button
              type="button"
              variant="primary"
              className="w-full"
              loading={google.isPending}
              disabled={busy}
              onClick={handleGoogleClick}
            >
              {!google.isPending && <GoogleMark />}
              Continue with Google
            </Button>
            <Button
              type="button"
              variant="soft"
              className="w-full"
              loading={siwe.isPending}
              disabled={busy}
              onClick={() => siwe.mutate()}
            >
              {!siwe.isPending && <Wallet size={18} aria-hidden="true" />}
              Sign in with Ethereum
            </Button>
          </div>

          {errorMessage && (
            <p role="alert" className="rounded-2xl border-2 border-outline bg-danger px-3 py-2 text-sm font-bold text-on-danger">
              {errorMessage}
            </p>
          )}

          <p className="text-center text-xs text-subtle">
            New accounts are created automatically with a personal multi-chain wallet.
          </p>
        </Card>
      </div>
    </main>
  )
}
