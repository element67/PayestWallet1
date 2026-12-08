'use client'

import { useState, type ReactNode } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { useMutation } from '@tanstack/react-query'
import {
  ArrowLeftRight, Bell, Bot, Coins, FlaskConical, Gauge, Home, Hourglass,
  LayoutDashboard, LogOut, Moon, Scale, Settings2, ShieldCheck, Sun, Tags, Users, Wallet,
} from 'lucide-react'
import { api, hasMinRole, isStaffRole, type PublicUser, type Role } from '@/lib/api'
import { isFirebaseConfigured, signInWithGooglePopup } from '@/lib/firebase'
import { useSession } from '@/lib/session'
import { signInWithEthereum } from '@/lib/siwe'
import { useTheme } from '@/lib/theme'
import { AppSkeleton } from '@/components/AppSkeleton'
import { Backdrop } from '@/components/Backdrop'
import { Badge, Button, Card, Field, cx } from '@/components/ui'
import { AlertsPanel } from '@/components/founder/AlertsPanel'
import { LimitsPanel } from '@/components/founder/LimitsPanel'
import { NairaAdmin } from '@/components/founder/NairaAdmin'
import { OrdersPanel } from '@/components/founder/OrdersPanel'
import { RatesPanel } from '@/components/founder/RatesPanel'
import { TestCredit } from '@/components/founder/TestCredit'
import { TokensAdmin } from '@/components/founder/TokensAdmin'
import { UsersPanel } from '@/components/founder/UsersPanel'
import { AgentMonitor } from '@/views/AgentMonitor'
import { Holds } from './panels/Holds'
import { Ledger } from './panels/Ledger'
import { Onchain } from './panels/Onchain'
import { Overview } from './panels/Overview'
import { System } from './panels/System'

interface Section {
  slug: string
  label: string
  title: string
  sub: string
  icon: typeof Home
  group: 'Monitor' | 'Manage' | 'Configure'
  minRole: Role
  render: () => ReactNode
}

const SECTIONS: Section[] = [
  { slug: '', label: 'Overview', title: 'Overview', sub: 'Health, volume and alerts at a glance.', icon: LayoutDashboard, group: 'Monitor', minRole: 'support', render: () => <Overview /> },
  { slug: 'alerts', label: 'Alerts and audit', title: 'Alerts and audit log', sub: 'Everything that needs a decision, and every change anyone made.', icon: Bell, group: 'Monitor', minRole: 'support', render: () => <AlertsPanel /> },
  { slug: 'ledger', label: 'Ledger health', title: 'Ledger health', sub: 'On-demand verification that the books balance.', icon: Scale, group: 'Monitor', minRole: 'support', render: () => <Ledger /> },
  { slug: 'system', label: 'Queue and chains', title: 'Queue and chain monitors', sub: 'Background jobs, blockchain readers and platform status.', icon: Gauge, group: 'Monitor', minRole: 'support', render: () => <System /> },
  { slug: 'agent', label: 'AI agent', title: 'Transaction monitor', sub: 'What the monitor is watching and deciding.', icon: Bot, group: 'Monitor', minRole: 'support', render: () => <AgentMonitor /> },
  { slug: 'onchain', label: 'Exchange and bridge', title: 'Exchange and bridge activity', sub: 'Unified swaps and bridges from app wallets.', icon: Coins, group: 'Monitor', minRole: 'support', render: () => <Onchain /> },
  { slug: 'holds', label: 'Held payouts', title: 'Held payouts', sub: 'Large payouts to a first-time destination, waiting out their cooling period.', icon: Hourglass, group: 'Manage', minRole: 'ops', render: () => <Holds /> },
  { slug: 'orders', label: 'Orders', title: 'Orders', sub: 'Every buy, sell and P2P order, with review actions.', icon: ArrowLeftRight, group: 'Manage', minRole: 'support', render: () => <OrdersPanel /> },
  { slug: 'users', label: 'Users', title: 'Users', sub: 'Customers, KYC tiers, roles and account status.', icon: Users, group: 'Manage', minRole: 'support', render: () => <UsersPanel /> },
  { slug: 'wallets', label: 'Naira wallets', title: 'Naira wallets', sub: 'Balances, transfers, P2P deposits and wallet security.', icon: Wallet, group: 'Manage', minRole: 'ops', render: () => <NairaAdmin /> },
  { slug: 'rates', label: 'Rates', title: 'Rates', sub: 'Buy and sell rates for each asset.', icon: Tags, group: 'Configure', minRole: 'admin', render: () => <RatesPanel /> },
  { slug: 'limits', label: 'Limits and fees', title: 'Limits, fees, vaults and support', sub: 'Risk scores, daily limits, fees, pause switch, vaults and support links.', icon: Settings2, group: 'Configure', minRole: 'admin', render: () => <LimitsPanel /> },
  { slug: 'tokens', label: 'Tokens', title: 'Token registry', sub: 'Which tokens exist on which network.', icon: ShieldCheck, group: 'Configure', minRole: 'admin', render: () => <TokensAdmin /> },
  { slug: 'credit', label: 'Test credit', title: 'Test credit', sub: 'Give test balances to accounts in this sandbox.', icon: FlaskConical, group: 'Configure', minRole: 'admin', render: () => <TestCredit /> },
]
const GROUPS = ['Monitor', 'Manage', 'Configure'] as const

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

function AdminSignIn() {
  const { signIn, config } = useSession()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const login = useMutation({
    mutationFn: () => api<{ user: PublicUser }>('/api/auth/login', { method: 'POST', body: { email, password } }),
    onMutate: () => setErrorMessage(null),
    onSuccess: (r) => signIn(r.user),
    onError: (e) => setErrorMessage(e.message),
  })
  const google = useMutation({
    mutationFn: async () => {
      const idToken = await signInWithGooglePopup()
      return await api<{ user: PublicUser }>('/api/auth/google', { method: 'POST', body: { idToken } })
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

  const busy = login.isPending || google.isPending || siwe.isPending

  const handleGoogleClick = () => {
    if (!isFirebaseConfigured() || config?.auth.google === false) {
      setErrorMessage(GOOGLE_SETUP_ERROR)
      return
    }
    google.mutate()
  }

  return (
    <main className="mx-auto grid min-h-dvh max-w-md items-center px-5 py-10">
      <Card className="space-y-4 p-6">
        <div className="display plate !inline-block text-xl">Payest Wallet Admin</div>
        <p className="text-sm text-subtle">Staff access only (support, ops, admin or founder).</p>

        <div className="space-y-2.5">
          <Button
            type="button"
            variant="primary"
            className="w-full"
            disabled={busy}
            loading={google.isPending}
            onClick={handleGoogleClick}
          >
            {!google.isPending && <GoogleMark />}
            Continue with Google
          </Button>
          <Button
            type="button"
            variant="soft"
            className="w-full"
            disabled={busy}
            loading={siwe.isPending}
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

        <div className="border-t border-line pt-3 text-center">
          <button
            type="button"
            aria-expanded={showPassword}
            onClick={() => {
              setShowPassword((open) => !open)
              setErrorMessage(null)
            }}
            className="text-xs font-semibold text-subtle underline hover:text-ink"
          >
            {showPassword ? 'Hide operator password sign-in' : 'Operator password sign-in'}
          </button>
        </div>

        {showPassword && (
          <form className="space-y-3" onSubmit={(e) => { e.preventDefault(); login.mutate() }}>
            <Field label="Email or username" type="text" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" autoCapitalize="none" disabled={busy} required />
            <Field label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" disabled={busy} required />
            <Button type="submit" variant="ghost" className="w-full" disabled={busy} loading={login.isPending}>Sign in</Button>
          </form>
        )}

        <Link href="/" className="block text-center text-xs font-extrabold underline">Back to the customer app</Link>
      </Card>
    </main>
  )
}

function NotAllowed() {
  const { signOut } = useSession()
  return (
    <main className="mx-auto grid min-h-dvh max-w-md items-center px-5 py-10">
      <Card className="space-y-4 p-6 text-center">
        <ShieldCheck size={36} className="mx-auto" />
        <h1 className="display text-2xl">Staff access only</h1>
        <p className="text-sm text-subtle">This account does not have staff permissions, so the admin dashboard is closed to it. Customers use the main app.</p>
        <Link href="/" className="inline-flex min-h-11 items-center justify-center rounded-full border-2 border-outline bg-accent px-5 text-sm font-extrabold text-accent-ink">Go to the customer app</Link>
        <button onClick={() => void signOut()} className="block w-full text-xs font-extrabold underline">Sign out</button>
      </Card>
    </main>
  )
}

function Shell({ section, allowed, visibleSections, children }: { section: Section; allowed: boolean; visibleSections: Section[]; children: ReactNode }) {
  const { user, signOut } = useSession()
  const { mode, toggleMode } = useTheme()
  const [menuOpen, setMenuOpen] = useState(false)
  const iconPill = 'border border-outline grid size-11 place-items-center rounded-full bg-card text-card-ink'
  const link = (s: Section, mobile?: boolean) => (
    <Link
      key={s.slug}
      href={s.slug ? `/admin/${s.slug}` : '/admin'}
      aria-current={s.slug === section.slug ? 'page' : undefined}
      className={cx(
        'no-pop flex min-h-11 shrink-0 items-center gap-3 rounded-full px-4 text-sm font-extrabold transition',
        s.slug === section.slug ? 'border-2 border-outline bg-accent text-accent-ink shadow-pop' : mobile ? 'border border-outline bg-card text-ink' : 'text-ink hover:bg-muted',
      )}
    >
      <s.icon size={18} />{s.label}
    </Link>
  )
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[300px_1fr]">
      <aside className="sticky top-0 hidden h-dvh flex-col p-5 lg:flex">
        <div className="glass flex h-full flex-col rounded-3xl p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="display plate !inline-block self-start text-xl">Admin</div>
            {user && <Badge kind={user.role === 'founder' ? 'live' : 'info'}>{user.role}</Badge>}
          </div>
          <nav className="scroll-thin mt-5 flex flex-1 flex-col gap-4 overflow-y-auto" aria-label="Admin sections">
            {GROUPS.map((g) => {
              const items = visibleSections.filter((s) => s.group === g)
              if (items.length === 0) return null
              return (
                <div key={g}>
                  <p className="eyebrow mb-1.5 px-2">{g}</p>
                  <div className="flex flex-col gap-1">{items.map((s) => link(s))}</div>
                </div>
              )
            })}
          </nav>
          <Link href="/" className="mt-3 flex min-h-11 items-center gap-3 rounded-full px-4 text-sm font-extrabold text-ink hover:bg-muted"><Home size={18} />Customer app</Link>
          <div className="mt-1 truncate px-2 text-xs font-semibold text-subtle">{user?.email ?? user?.name}</div>
        </div>
      </aside>

      <div className="min-w-0 pb-16">
        <header className="liquid sticky top-0 z-20 px-4 py-4 lg:px-8">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2 lg:hidden">
              <div className="display plate text-xl">Admin</div>
              {user && <Badge kind={user.role === 'founder' ? 'live' : 'info'}>{user.role}</Badge>}
            </div>
            <div className="ml-auto flex items-center gap-2">
              <Link href="/" aria-label="Customer app" title="Customer app" className={cx(iconPill, 'lg:hidden')}><Home size={18} /></Link>
              <button onClick={toggleMode} aria-label={mode === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'} title={mode === 'dark' ? 'Light mode' : 'Dark mode'} className={iconPill}>{mode === 'dark' ? <Sun size={18} /> : <Moon size={18} />}</button>
              <button onClick={() => void signOut()} aria-label="Sign out" className={iconPill}><LogOut size={18} /></button>
            </div>
          </div>
          <div className="mt-3 lg:hidden">
            <button onClick={() => setMenuOpen((o) => !o)} aria-expanded={menuOpen} className="border border-outline flex min-h-11 w-full items-center justify-between rounded-full bg-card px-4 text-sm font-extrabold text-card-ink">
              <span className="flex items-center gap-2"><section.icon size={18} />{section.label}</span><span>{menuOpen ? 'Close menu' : 'All sections'}</span>
            </button>
            {menuOpen && <nav className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2" aria-label="Admin sections" onClick={() => setMenuOpen(false)}>{visibleSections.map((s) => link(s, true))}</nav>}
          </div>
        </header>
        <main className="mx-auto w-full max-w-6xl px-4 lg:px-8">
          <div className="mb-5">
            <h1 className="plate display text-3xl">{section.title}</h1>
            <p className="plate-sub mt-3 text-sm font-semibold">{section.sub}</p>
          </div>
          {allowed ? children : (
            <Card className="space-y-3 p-6">
              <h2 className="display text-xl">Access restricted</h2>
              <p className="text-sm text-subtle">Your current role (<b>{user?.role}</b>) does not include permission for this section (requires <b>{section.minRole}</b>).</p>
              <Link href="/admin" className="inline-flex min-h-11 items-center rounded-full border-2 border-outline bg-accent px-5 text-sm font-extrabold text-accent-ink">Return to overview</Link>
            </Card>
          )}
        </main>
      </div>
    </div>
  )
}

export default function AdminApp() {
  const { user, loading } = useSession()
  const path = usePathname() ?? '/admin'
  const slug = path.replace(/^\/admin\/?/, '').split('/')[0] ?? ''
  const section = SECTIONS.find((s) => s.slug === slug) ?? SECTIONS[0]
  if (loading) return <AppSkeleton />
  if (!user) return <AdminSignIn />
  if (!isStaffRole(user.role)) return <NotAllowed />
  const visibleSections = SECTIONS.filter((s) => hasMinRole(user.role, s.minRole))
  const allowed = hasMinRole(user.role, section.minRole)
  return (
    <>
      <Backdrop />
      <Shell section={section} allowed={allowed} visibleSections={visibleSections}>{section.render()}</Shell>
    </>
  )
}
