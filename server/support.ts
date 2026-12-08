/**
 * Help and support. Channels are stored in the `settings` table so admins can configure them at runtime:
 *   support_ai_url        https address of the AI support agent (for example a hosted chat page)
 *   support_telegram_url  https address of the official Telegram community (https://t.me/...)
 *   support_email         address that receives support mail
 * Unconfigured or invalid entries are returned as null.
 */
import { setting } from './db'
import { route } from './http'

export const TELEGRAM_HOST_RE = /^(t\.me|telegram\.me|telegram\.org)$/i

export function httpsUrl(v: string | undefined, hosts?: RegExp): string | null {
  if (!v) return null
  try {
    const u = new URL(v.trim())
    if (u.protocol !== 'https:' || u.username || u.password) return null
    if (hosts && !hosts.test(u.hostname)) return null
    return u.toString()
  } catch {
    return null
  }
}

export function emailAddr(v: string | undefined): string | null {
  if (!v) return null
  const trimmed = v.trim()
  return /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/.test(trimmed) ? trimmed : null
}

export interface SupportChannels {
  ai: string | null
  telegram: string | null
  email: string | null
}

export const FAQS: { q: string; a: string }[] = [
  { q: 'Is this real money?', a: 'No. Payest Wallet runs in sandbox mode: Naira payouts, vault releases and non-Arc chains are simulated. USDC on Arc Testnet is the one live chain.' },
  { q: 'How do I add funds to test?', a: 'Ask an admin for a sandbox Test credit or use a testnet faucet.' },
  { q: 'Where is my transaction PIN?', a: 'More, Settings, Security. You set it once and use it for Naira payments, transfers and buys.' },
  { q: 'How do I scan a payment QR code?', a: 'Tap the scan icon at the top of the screen and point the camera at a wallet address QR code. You land on Send with the address filled in, and you still review and confirm the payment yourself.' },
  { q: 'How do I change my picture or details?', a: 'Tap your picture at the top of the screen, or open More, Profile. You can upload or change your picture and edit your name, email and phone.' },
  { q: 'How do I make the letters bigger?', a: 'More, Settings, Display, Text size. Pick Small, Medium, Large or Extra large. It is saved to your account.' },
  { q: 'How do I sign out?', a: 'More, Settings, Logout. You are asked to confirm first.' },
]

export async function supportChannels(): Promise<SupportChannels> {
  const [ai, telegram, email] = await Promise.all([
    setting('support_ai_url'),
    setting('support_telegram_url'),
    setting('support_email'),
  ])
  return {
    ai: httpsUrl(ai),
    telegram: httpsUrl(telegram, TELEGRAM_HOST_RE),
    email: emailAddr(email),
  }
}

route('GET', '/api/support', 'user', async () => ({ channels: await supportChannels(), faqs: FAQS }), [60, 60_000])
