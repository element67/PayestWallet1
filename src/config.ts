/**
 * wagmi configuration
 */

import { http, createConfig } from 'wagmi'
import { arbitrum, base, mainnet, optimism, polygon } from 'viem/chains'
import { injected } from 'wagmi/connectors'
import { arcMainnet } from './lib/arcChain'

export const config = createConfig({
  chains: [arcMainnet, mainnet, base, arbitrum, optimism, polygon],
  connectors: [injected()],
  transports: {
    [arcMainnet.id]: http(),
    [mainnet.id]: http(),
    [base.id]: http(),
    [arbitrum.id]: http(),
    [optimism.id]: http(),
    [polygon.id]: http(),
  },
})
