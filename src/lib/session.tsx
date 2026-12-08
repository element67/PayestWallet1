import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { api, type AppConfig, type PublicUser } from './api'
import { signOutFirebase } from './firebase'

interface Ctx {
  user: PublicUser | null
  loading: boolean
  config: AppConfig | undefined
  signIn: (user: PublicUser) => void
  signOut: () => Promise<void>
}
const SessionCtx = createContext<Ctx | null>(null)

export function SessionProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient()
  const [user, setUser] = useState<PublicUser | null>(null)
  const [booting, setBooting] = useState(true)

  useEffect(() => {
    let cancelled = false
    api<{ user: PublicUser }>('/api/me')
      .then((r) => {
        if (!cancelled) setUser(r.user)
      })
      .catch(() => {
        if (!cancelled) setUser(null)
      })
      .finally(() => {
        if (!cancelled) setBooting(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Rotate the HttpOnly session cookie every 20 minutes: the old session stops working immediately.
  useEffect(() => {
    if (!user) return
    const t = setInterval(() => {
      api<{ ok: boolean }>('/api/auth/rotate', { method: 'POST' }).catch(() => undefined)
    }, 20 * 60_000)
    return () => clearInterval(t)
  }, [user])

  const { data: config } = useQuery({
    queryKey: ['config'],
    queryFn: () => api<AppConfig>('/api/config'),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
  })

  const signIn = useCallback((u: PublicUser) => {
    qc.clear()
    setUser(u)
  }, [qc])

  const signOut = useCallback(async () => {
    await Promise.all([
      api('/api/auth/logout', { method: 'POST' }).catch(() => undefined),
      signOutFirebase().catch(() => undefined),
    ])
    qc.clear()
    setUser(null)
  }, [qc])

  const value = useMemo<Ctx>(
    () => ({ user, loading: booting, config, signIn, signOut }),
    [user, booting, config, signIn, signOut],
  )
  return <SessionCtx.Provider value={value}>{children}</SessionCtx.Provider>
}

export function useSession() {
  const c = useContext(SessionCtx)
  if (!c) throw new Error('useSession must be used inside SessionProvider')
  return c
}
