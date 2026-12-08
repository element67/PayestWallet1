/**
 * Client-side Sign-In with Ethereum (EIP-4361) using the browser's injected EIP-1193 wallet via `viem`.
 */
import { createWalletClient, custom, getAddress, type EIP1193Provider } from 'viem'
import { createSiweMessage } from 'viem/siwe'
import { api, type PublicUser } from './api'
import { isFirebaseConfigured, signInFirebaseCustomToken } from './firebase'

interface WindowWithEthereum {
  ethereum?: EIP1193Provider
}

function getInjectedProvider(): EIP1193Provider {
  if (typeof window === 'undefined') {
    throw new Error('Wallet sign-in is only available in a browser.')
  }
  const eth = (window as unknown as WindowWithEthereum).ethereum
  if (!eth) {
    throw new Error('No Ethereum wallet detected. Install MetaMask or another browser wallet.')
  }
  return eth
}

function isUserRejection(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  const e = err as { code?: unknown; name?: unknown; cause?: unknown }
  if (e.code === 4001 || e.name === 'UserRejectedRequestError') return true
  if (e.cause && e.cause !== err) return isUserRejection(e.cause)
  return false
}

async function requestAndSignSiwe(statement: string): Promise<{ message: string; signature: string }> {
  const provider = getInjectedProvider()
  const client = createWalletClient({ transport: custom(provider) })
  try {
    const addresses = await client.requestAddresses()
    const rawAddress = addresses[0]
    if (!rawAddress) throw new Error('No wallet account was selected.')
    const address = getAddress(rawAddress)
    const chainId = await client.getChainId()
    const { nonce, expiresAt } = await api<{ nonce: string; expiresAt: number }>('/api/auth/siwe/nonce')
    const message = createSiweMessage({
      address,
      chainId,
      domain: window.location.host,
      nonce,
      uri: window.location.origin,
      version: '1',
      statement,
      issuedAt: new Date(),
      expirationTime: new Date(expiresAt),
    })
    const signature = await client.signMessage({ account: address, message })
    return { message, signature }
  } catch (err) {
    if (isUserRejection(err)) {
      throw new Error('Wallet signature request was cancelled.')
    }
    throw err instanceof Error ? err : new Error('Could not sign the wallet message.')
  }
}

/** Authenticates with an injected Ethereum wallet and establishes an `HttpOnly` session cookie. */
export async function signInWithEthereum(): Promise<{
  user: PublicUser
  address: string
  firebaseCustomToken: string | null
}> {
  const { message, signature } = await requestAndSignSiwe('Sign in to Payest Wallet (Sandbox).')
  const res = await api<{ user: PublicUser; address: string; firebaseCustomToken: string | null }>(
    '/api/auth/siwe/verify',
    { method: 'POST', body: { message, signature } },
  )
  if (res.firebaseCustomToken && isFirebaseConfigured()) {
    await signInFirebaseCustomToken(res.firebaseCustomToken).catch(() => undefined)
  }
  return res
}

/** Links an injected Ethereum wallet to the currently signed-in account. */
export async function linkEthereumWallet(): Promise<{ address: string }> {
  const { message, signature } = await requestAndSignSiwe('Link this Ethereum wallet to your Payest Wallet account.')
  return await api<{ address: string }>('/api/auth/siwe/link', {
    method: 'POST',
    body: { message, signature },
  })
}
