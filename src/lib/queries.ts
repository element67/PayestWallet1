import { useQuery } from '@tanstack/react-query'
import { api, type Asset, type Balances, type BankAccount, type Notification, type Order } from './api'

export const TERMINAL = ['completed', 'failed', 'expired', 'cancelled', 'rejected', 'reversed']

export const useAssets = () =>
  useQuery({ queryKey: ['assets'], queryFn: () => api<{ assets: Asset[] }>('/api/assets').then((r) => r.assets), refetchInterval: 60_000, refetchIntervalInBackground: false })

export const useBalances = () =>
  useQuery({ queryKey: ['balances'], queryFn: () => api<Balances>('/api/balances'), refetchInterval: 20_000, refetchIntervalInBackground: false })

export const useOrders = () =>
  useQuery({
    queryKey: ['orders'],
    queryFn: () => api<{ orders: Order[] }>('/api/orders').then((r) => r.orders),
    refetchInterval: (q) => (q.state.data?.some((o) => !TERMINAL.includes(o.status)) ? 5_000 : 30_000),
    refetchIntervalInBackground: false,
  })

export const useOrder = (id: string | null) =>
  useQuery({
    queryKey: ['order', id],
    enabled: Boolean(id),
    queryFn: () => api<{ order: Order }>(`/api/orders/${id}`).then((r) => r.order),
    refetchInterval: (q) => (q.state.data && TERMINAL.includes(q.state.data.status) ? false : 3_000),
    refetchIntervalInBackground: false,
  })

export const useBanks = () => useQuery({ queryKey: ['banks'], queryFn: () => api<{ accounts: BankAccount[] }>('/api/bank-accounts').then((r) => r.accounts) })

export const useNotifications = () =>
  useQuery({
    queryKey: ['notifications'],
    queryFn: () => api<{ notifications: Notification[] }>('/api/notifications').then((r) => r.notifications),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  })
