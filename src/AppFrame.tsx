'use client'

/*
 * The frame shared by every customer page: wallet, query and theme providers, the sign-in gate and the navigation shell.
 * Pages render inside it as children. It is loaded in the browser only (see src/app/(app)/layout.tsx), so every browser
 * API used below is safe at import time.
 */

import { StrictMode, type ReactNode } from 'react'
import { WagmiProvider } from 'wagmi'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ConnectKitProvider } from 'connectkit'
import { Toaster } from 'sonner'
import { config } from './config'
import { AppSkeleton } from './components/AppSkeleton'
import { AuthScreen } from './components/AuthScreen'
import { Backdrop } from './components/Backdrop'
import { Shell } from './components/Shell'
import { NavProvider, useNav } from './lib/navigation'
import { SessionProvider, useSession } from './lib/session'
import { ThemeProvider } from './lib/theme'
import { TextSizeProvider } from './lib/textSize'
import { installShareSync } from './lib/share'
import { applyTheme, localMode } from './lib/themes'
import { applyTextSize, localTextSize } from './lib/textSizes'

const queryClient = new QueryClient()

// The wallet-connect popup reads the same theme tokens as the rest of the app.
const connectTheme = {
  '--ck-font-family': 'Inter, ui-sans-serif, system-ui, sans-serif',
  '--ck-border-radius': '24px',
  '--ck-overlay-background': 'rgb(8 10 16 / 0.4)',
  '--ck-overlay-backdrop-filter': 'blur(8px)',
  '--ck-body-background': 'var(--card)',
  '--ck-body-background-secondary': 'var(--card-muted)',
  '--ck-body-background-secondary-hover-background': 'var(--card-strong)',
  '--ck-body-background-tertiary': 'var(--card-muted)',
  '--ck-body-color': 'var(--card-ink)',
  '--ck-body-color-muted': 'var(--card-subtle)',
  '--ck-body-color-muted-hover': 'var(--card-ink)',
  '--ck-body-divider': 'var(--card-divider)',
  '--ck-primary-button-background': 'var(--card-muted)',
  '--ck-primary-button-hover-background': 'var(--card-strong)',
  '--ck-secondary-button-background': 'var(--card-muted)',
  '--ck-secondary-button-hover-background': 'var(--card-strong)',
  '--ck-focus-color': 'var(--accent)',
  '--ck-modal-box-shadow': '0 0 0 1px var(--outline)',
  '--ck-primary-button-box-shadow': '0 0 0 1px var(--outline)',
  '--ck-secondary-button-box-shadow': '0 0 0 1px var(--outline)',
} as Record<string, string>

// The saved theme is applied before the first paint of the app, so there is no flash of the wrong colours.
applyTheme(localMode())
applyTextSize(localTextSize())
installShareSync()

/** Sign-in gate and navigation shell around whichever page is open. */
function Frame({ children }: { children: ReactNode }) {
  const { user, loading } = useSession()
  const { view, go } = useNav()
  if (loading) return <AppSkeleton />
  if (!user) return <AuthScreen />
  return <Shell view={view} go={go}>{children}</Shell>
}

export default function AppFrame({ children }: { children: ReactNode }) {
  return (
    <StrictMode>
      <div id="root">
      <WagmiProvider config={config}>
        <QueryClientProvider client={queryClient}>
          <ConnectKitProvider customTheme={connectTheme}>
            <SessionProvider>
              <ThemeProvider>
                <TextSizeProvider>
                  <NavProvider>
                    <Backdrop />
                    <Frame>{children}</Frame>
                  </NavProvider>
                </TextSizeProvider>
              </ThemeProvider>
            </SessionProvider>
            <Toaster
              position="top-center"
              toastOptions={{
                unstyled: true,
                classNames: {
                  toast: 'sticker flex w-full items-center gap-3 rounded-2xl p-4 text-sm font-bold',
                  title: 'font-extrabold',
                  description: 'text-xs font-medium',
                  error: '!bg-danger !text-on-danger',
                  success: '',
                  actionButton: 'rounded-full bg-accent px-3 py-1 text-accent-ink',
                  cancelButton: 'rounded-full border-2 border-outline bg-muted px-3 py-1 text-ink',
                },
              }}
            />
          </ConnectKitProvider>
        </QueryClientProvider>
      </WagmiProvider>
      </div>
    </StrictMode>
  )
}
