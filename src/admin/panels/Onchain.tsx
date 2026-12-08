import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { api } from '@/lib/api'
import { ago, short } from '@/lib/format'
import { Badge, Button, Card, Empty, PanelSkeleton, Segmented, Stat } from '@/components/ui'
import { TradeSettings } from '@/components/founder/TradeSettings'

interface Op { id: string; email: string | null; kind: string; provider: string; mode: string; from: string; to: string; tokenIn: string; tokenOut: string; amountIn: string; amountOut: string | null; status: string; error: string | null; steps: string[]; hashes: string[]; createdAt: number }
interface Onchain {
  mode: 'testnet' | 'mainnet'
  last24h: { kind: string; provider: string; status: string; count: number }[]
  ops: Op[]
}

export const useOnchainActivity = () =>
  useQuery({
    queryKey: ['admin-onchain'],
    queryFn: () => api<Onchain>('/api/admin/onchain'),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  })

const kind = (s: string): 'good' | 'bad' | 'warn' => (s === 'completed' ? 'good' : s === 'failed' ? 'bad' : 'warn')
const count = (rows: Onchain['last24h'], pick: (r: Onchain['last24h'][number]) => boolean) => rows.filter(pick).reduce((n, r) => n + r.count, 0)

/** Swaps (including Uniswap) and bridges recorded in `trade_ops`, signed from app wallets, plus trade settings. */
export function Onchain() {
  const { data, refetch, isFetching } = useOnchainActivity()
  const [view, setView] = useState<'swap' | 'bridge'>('swap')
  if (!data) return <PanelSkeleton label="Loading onchain activity" />
  const failed = count(data.last24h, (r) => r.status === 'failed')
  const rows = data.ops.filter((o) => o.kind === view)
  return (
    <div className="space-y-5">
      <TradeSettings />
      <Card strong className="grid grid-cols-2 gap-5 p-6 lg:grid-cols-4">
        <Stat label="Swaps, 24h" value={count(data.last24h, (r) => r.kind === 'swap')} sub="all providers" />
        <Stat label="Bridges, 24h" value={count(data.last24h, (r) => r.kind === 'bridge')} sub="all providers" />
        <Stat label="Failed, 24h" value={failed} sub="swaps and bridges" />
        <Stat label="Network mode" value={data.mode === 'mainnet' ? 'Mainnet' : 'Testnet'} sub="set above" />
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="w-full max-w-xs">
          <Segmented value={view} onChange={setView} options={[{ value: 'swap', label: 'Swaps' }, { value: 'bridge', label: 'Bridges' }]} />
        </div>
        <Button variant="soft" className="!min-h-10 !px-4 text-xs" loading={isFetching} onClick={() => void refetch()}>
          Refresh
        </Button>
      </div>

      <Card className="overflow-hidden p-2">
        {rows.length === 0 && <Empty title={`No ${view}s yet`} body="Trades started from app wallets appear here." />}
        <div className="divide-y divide-line">
          {rows.map((o) => (
            <div key={o.id} className="px-3 py-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold">{o.amountIn} {o.tokenIn}{o.kind === 'swap' ? ` to ${o.tokenOut}` : ''}</span>
                <span className="text-subtle">{o.from === o.to ? o.from : `${o.from} to ${o.to}`}</span>
                <Badge kind={kind(o.status)}>{o.status}</Badge>
                <Badge kind="info">{o.provider}</Badge>
                <Badge kind={o.mode === 'mainnet' ? 'warn' : 'info'}>{o.mode}</Badge>
                <span className="ml-auto text-xs text-subtle">{o.email ?? 'Wallet account'} · {ago(o.createdAt)}</span>
              </div>
              <p className="mono mt-1 text-xs text-subtle">{o.steps.join(' · ') || 'no steps yet'}{o.amountOut ? ` · received ${o.amountOut}` : ''}</p>
              <div className="mt-1 flex flex-wrap gap-x-3 text-xs">{o.hashes.map((h) => <span key={h} className="mono">{short(h, 8, 6)}</span>)}</div>
              {o.error && <p className="mt-1 break-words text-xs text-danger">{o.error}</p>}
            </div>
          ))}
        </div>
      </Card>
    </div>
  )
}
