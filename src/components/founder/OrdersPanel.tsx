import { useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api, type Order } from '@/lib/api'
import { ago, crypto, ngn } from '@/lib/format'
import { Badge, Button, Card, Empty, ListSkeleton, StatusBadge, TokenIcon } from '../ui'

const FILTERS = ['', 'completed', 'awaiting_finality', 'flagged', 'failed', 'reversed'] as const
const LIMIT = 50

export function OrdersPanel() {
  const qc = useQueryClient()
  const [status, setStatus] = useState<string>('')
  const [offset, setOffset] = useState(0)
  const { data, isFetching } = useQuery({
    queryKey: ['admin-orders', status, offset],
    queryFn: () => {
      const params = new URLSearchParams({ limit: String(LIMIT), offset: String(offset) })
      if (status) params.set('status', status)
      return api<{ orders: Order[]; total?: number }>(`/api/admin/orders?${params.toString()}`)
    },
    refetchInterval: 20_000,
    refetchIntervalInBackground: false,
    placeholderData: keepPreviousData,
  })
  const review = useMutation({
    mutationFn: (v: { id: string; action: 'approve' | 'reject' }) => api(`/api/admin/orders/${v.id}/review`, { method: 'POST', body: { action: v.action } }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin-orders'] }),
    onError: (e) => toast.error(e.message),
  })
  const orders = data?.orders
  const total = data?.total ?? orders?.length ?? 0
  const start = total === 0 ? 0 : offset + 1
  const end = Math.min(offset + (orders?.length ?? 0), total)
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <button key={f} onClick={() => { setStatus(f); setOffset(0) }} className={`min-h-9 shrink-0 rounded-xl px-3 text-xs font-semibold ${status === f ? 'bg-accent text-accent-ink' : 'border border-line hover:bg-muted'}`}>{f || 'All'}</button>
        ))}
      </div>
      <Card className="p-2">
        {!orders && <ListSkeleton bare rows={4} label="Loading transactions" />}
        {orders?.length === 0 && <Empty title="No transactions match" />}
        {(orders ?? []).map((o) => (
          <div key={o.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 hover:bg-muted">
            <div className="flex min-w-0 items-center gap-3">
              <TokenIcon symbol={o.asset} size={32} />
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">{o.side === 'sell' ? 'Sell' : 'Buy'} {crypto(o.cryptoAmount)} {o.asset} · {ngn(o.grossNgn)}</div>
                <div className="mono truncate text-xs text-subtle">{o.userEmail ?? 'Wallet account'} · {o.id} · {ago(o.createdAt)}</div>
                {o.riskFlags.length > 0 && <div className="text-xs text-warn">risk {o.riskScore}: {o.riskFlags.join(', ')}</div>}
              </div>
            </div>
            <div className="flex items-center gap-2">
              {o.mode === 'sandbox' && <Badge kind="sandbox">Sim</Badge>}
              <StatusBadge status={o.status} />
              {o.status === 'flagged' && (
                <>
                  <Button variant="soft" className="!min-h-9 !px-3 text-xs" onClick={() => review.mutate({ id: o.id, action: 'approve' })}>Approve</Button>
                  <Button variant="ghost" className="!min-h-9 !px-3 text-xs" onClick={() => review.mutate({ id: o.id, action: 'reject' })}>Reject</Button>
                </>
              )}
            </div>
          </div>
        ))}
      </Card>
      {orders && total > LIMIT && (
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-subtle">
          <span>Showing {start}–{end} of {total.toLocaleString()} {isFetching ? '· updating…' : ''}</span>
          <div className="flex items-center gap-2">
            <Button variant="soft" className="!min-h-9 !px-3 text-xs" disabled={offset === 0} onClick={() => setOffset((o) => Math.max(0, o - LIMIT))}>Previous</Button>
            <Button variant="soft" className="!min-h-9 !px-3 text-xs" disabled={offset + LIMIT >= total} onClick={() => setOffset((o) => o + LIMIT)}>Next</Button>
          </div>
        </div>
      )}
    </div>
  )
}
