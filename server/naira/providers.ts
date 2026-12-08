/**
 * Provider adapter for the Naira wallet. Everything here is a clearly labelled SANDBOX simulation:
 * no bank is contacted and no real money moves. The adapter implements a small interface,
 * so a production provider can be swapped in without touching the wallet, ledger or UI.
 *
 * Deterministic test hooks (documented in the UI):
 *  - account numbers ending in 0000 are "not found" at verification
 *  - account numbers ending in 9999 verify fine but the provider rejects the transfer, triggering an automatic reversal
 */
import { createHash } from 'node:crypto'
import { CONFIG } from '../config'

if (CONFIG.realMoney) throw new Error('Sandbox adapters must never run with real money enabled')

export const PAYMENT_MODE = CONFIG.paymentMode

/* The CBN bank codes below are the real codes of these banks; verification and transfers are simulated. */
export const BANKS = [
  { code: '044', name: 'Access Bank' },
  { code: '058', name: 'Guaranty Trust Bank' },
  { code: '011', name: 'First Bank of Nigeria' },
  { code: '033', name: 'United Bank for Africa' },
  { code: '057', name: 'Zenith Bank' },
  { code: '232', name: 'Sterling Bank' },
  { code: '070', name: 'Fidelity Bank' },
  { code: '050', name: 'Ecobank Nigeria' },
  { code: '032', name: 'Union Bank of Nigeria' },
  { code: '035', name: 'Wema Bank' },
] as const

const NAMES = [
  'ADEBAYO OLUWASEUN TUNDE', 'CHIDINMA GRACE OKAFOR', 'IBRAHIM MUSA BELLO', 'FATIMA ZAINAB YUSUF', 'EMEKA CHUKWUDI NWOSU',
  'BLESSING OMOWUMI ADEYEMI', 'TUNDE BABATUNDE ALABI', 'HALIMA AISHA SULEIMAN', 'KELECHI IFEOMA EZE', 'SAMUEL DAVID AKPAN',
  'NGOZI PATIENCE OBI', 'YUSUF ABDULLAHI GARBA',
]
const hash = (s: string) => createHash('sha256').update(s).digest()
const pick = <T,>(arr: readonly T[], seed: string): T => arr[hash(seed)[0] % arr.length]

export interface Resolved { name: string; sandbox: true }

export const bankProvider = {
  id: 'sandbox-bank',
  label: 'Sandbox bank network (simulated)',
  resolveAccount(bankCode: string, accountNumber: string): Resolved | null {
    if (!BANKS.some((b) => b.code === bankCode) || !/^\d{10}$/.test(accountNumber)) return null
    if (accountNumber.endsWith('0000')) return null
    return { name: pick(NAMES, `${bankCode}:${accountNumber}`), sandbox: true }
  },
  transfer(reference: string, bankCode: string, accountNumber: string): { ok: boolean; providerRef?: string; reason?: string } {
    if (accountNumber.endsWith('9999')) return { ok: false, reason: 'The beneficiary bank rejected the transfer (sandbox failure test).' }
    return { ok: true, providerRef: `SBX-BANK-${hash(reference + bankCode + accountNumber).toString('hex').slice(0, 12).toUpperCase()}` }
  },
}
