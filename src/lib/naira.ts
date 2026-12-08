import { useQuery } from '@tanstack/react-query'
import { api } from './api'

export interface NairaWallet {
  balance: string; currency: 'NGN'; status: 'active' | 'frozen'; freezeReason: string | null; mode: 'SANDBOX'
  account: { number: string; bank: string; name: string; sandbox: boolean }
  pin: { set: boolean; lockedUntil: number | null }
  profile: { username: string | null; phone: string | null }
  limits: { daily: string; spent24h: string; remaining: string }
  fees: { bankTransfer: string }
}
export interface Txn {
  id: string; reference: string; type: string; direction: 'credit' | 'debit'; amount: string; fee: string; total: string
  status: 'pending' | 'processing' | 'held' | 'pending_review' | 'success' | 'failed' | 'reversed'
  title: string; counterparty: string | null; note: string | null; meta: Record<string, unknown>; failureReason: string | null
  reversed: boolean; underReview: boolean; createdAt: number; completedAt: number | null; sandbox: boolean
}
export interface NairaOverview { wallet: NairaWallet; recent: Txn[]; pending: number }
export interface NairaConfig {
  mode: 'SANDBOX'; minTransferNgn: string; banks: { code: string; name: string }[]
  hints: { notFound: string; providerFailure: string }
}

export const useNairaOverview = () =>
  useQuery({ queryKey: ['naira'], queryFn: () => api<NairaOverview>('/api/naira/overview'), refetchInterval: 20_000, refetchIntervalInBackground: false, staleTime: 10_000 })
export const useNairaConfig = () => useQuery({ queryKey: ['naira-config'], queryFn: () => api<NairaConfig>('/api/naira/config'), staleTime: 300_000 })
export const useTxn = (id: string | null) =>
  useQuery({
    queryKey: ['naira-txn', id], enabled: Boolean(id),
    queryFn: () => api<{ transaction: Txn }>(`/api/naira/transactions/${id}`).then((r) => r.transaction),
    refetchInterval: (q) => (q.state.data && ['success', 'failed', 'reversed'].includes(q.state.data.status) ? false : 1200),
  })

/** One idempotency key per attempt: reuse it for retries of the same request, create a new one for a new request. */
export const newKey = () => `k${crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`

export const TYPE_LABEL: Record<string, string> = {
  p2p_deposit: 'Deposit', bank_transfer: 'Bank transfer', internal_transfer: 'Transfer', internal_credit: 'Received', adjustment: 'Adjustment',
}
export const TXN_STATUS: Record<string, { label: string; kind: 'good' | 'bad' | 'warn' | 'info' }> = {
  success: { label: 'Successful', kind: 'good' }, failed: { label: 'Failed', kind: 'bad' }, reversed: { label: 'Reversed', kind: 'warn' },
  processing: { label: 'Processing', kind: 'info' }, held: { label: 'On hold', kind: 'warn' }, pending: { label: 'Pending', kind: 'info' }, pending_review: { label: 'Under review', kind: 'warn' },
}
