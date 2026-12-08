/**
 * The providers shown in the "Powered by" row under the swap and bridge cards. A provider whose status is "live"
 * shows its full-color logo; one that is "soon" shows a grayscale logo at low opacity (on hold until mainnet).
 * The mainnet-integrations flag comes from the server's `/api/config` (`AppConfig.mainnetIntegrations`).
 *
 * Logos are the providers' official files, unmodified, in /public/assets/providers (see the README there).
 */
export type ProviderStatus = 'live' | 'soon'

export interface PoweredProvider {
  id: string
  /** Read by screen readers only; never drawn as visible text. */
  name: string
  /** Logo for light mode and for dark mode. A dark logo gets its white variant on dark backgrounds. */
  logoLight: string
  logoDark: string
  status: ProviderStatus
}

const DIR = '/assets/providers'

export function swapProviders(mainnetEnabled = true): PoweredProvider[] {
  const held: ProviderStatus = mainnetEnabled ? 'live' : 'soon'
  return [
    { id: 'uniswap', name: 'Uniswap', logoLight: `${DIR}/uniswap-horizontal-pink.svg`, logoDark: `${DIR}/uniswap-horizontal-pink.svg`, status: 'live' },
    { id: 'lifi', name: 'LI.FI', logoLight: `${DIR}/lifi-horizontal-black.svg`, logoDark: `${DIR}/lifi-horizontal-white.svg`, status: held },
    { id: 'circle', name: 'Circle', logoLight: `${DIR}/circle-logo-dark.svg`, logoDark: `${DIR}/circle-logo-white.svg`, status: held },
    { id: 'achswap', name: 'AchSwap', logoLight: `${DIR}/achswap-lockup-blue.svg`, logoDark: `${DIR}/achswap-lockup-white.svg`, status: held },
  ]
}

export function bridgeProviders(mainnetEnabled = true): PoweredProvider[] {
  const held: ProviderStatus = mainnetEnabled ? 'live' : 'soon'
  return [
    { id: 'circle', name: 'Circle', logoLight: `${DIR}/circle-logo-dark.svg`, logoDark: `${DIR}/circle-logo-white.svg`, status: 'live' },
    { id: 'lifi', name: 'LI.FI', logoLight: `${DIR}/lifi-horizontal-black.svg`, logoDark: `${DIR}/lifi-horizontal-white.svg`, status: held },
  ]
}

export const POWERED_BY: PoweredProvider[] = swapProviders()
export const BRIDGE_POWERED_BY: PoweredProvider[] = bridgeProviders()
