import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckCircle2, Scale, ShieldAlert } from 'lucide-react'
import { toast } from 'sonner'
import { api } from '@/lib/api'
import { ago, ngn } from '@/lib/format'
import { Badge, Button, Card, Empty, Stat } from '@/components/ui'
import { useSystemHealth } from './System'

interface Verify {
  ok: boolean
  entries: number
  unbalanced: { txn_id: string; asset: string; net: string }[]
  mismatched: { owner: string; asset: string; computed: string; cached: string }[]
  checkedAt: number
}
interface Overview { liquidity: { ngn: string; crypto: { symbol: string; amount: string }[] }; feesNgn: string }

/** Double-entry integrity: run on demand so full ledger scans never run inside a background poll loop. */
export function Ledger() {
  const qc = useQueryClient()
  const { data: v } = useQuery<Verify>({
    queryKey: ['admin-ledger'],
    queryFn: () => api<Verify>('/api/admin/naira/ledger/verify'),
    enabled: false,
  })
  const { data: o } = useQuery({
    queryKey: ['admin-overview'],
    queryFn: () => api<Overview>('/api/admin/overview'),
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  })
  const { data: sys } = useSystemHealth()
  const runCheck = useMutation({
    mutationFn: () => api<Verify>('/api/admin/naira/ledger/verify', { method: 'POST' }),
    onSuccess: (result) => {
      qc.setQueryData(['admin-ledger'], result)
      void qc.invalidateQueries({ queryKey: ['admin-system'] })
      void qc.invalidateQueries({ queryKey: ['a-naira-sec'] })
    },
    onError: (e) => toast.error(e.message),
  })

  return (
    <div className="space-y-5">
      <Card strong className="flex flex-wrap items-center gap-4 p-6">
        {v ? (
          v.ok ? <CheckCircle2 size={32} className="text-success" /> : <ShieldAlert size={32} className="text-danger" />
        ) : sys?.ledger ? (
          sys.ledger.ok ? <CheckCircle2 size={32} className="text-success" /> : <ShieldAlert size={32} className="text-danger" />
        ) : (
          <Scale size={32} className="text-subtle" />
        )}
        <div className="min-w-0 flex-1">
          {v ? (
            <>
              <h2 className="text-xl font-extrabold">{v.ok ? 'The ledger is balanced' : 'The ledger has problems'}</h2>
              <p className="text-sm text-subtle">
                {v.entries.toLocaleString()} entries checked · last checked {ago(v.checkedAt)} ({new Date(v.checkedAt).toLocaleString()}).
                Entries can never be edited or deleted, so a problem here means a bug or tampering.
              </p>
            </>
          ) : sys?.ledger ? (
            <>
              <h2 className="text-xl font-extrabold">{sys.ledger.ok ? 'Last cached check: balanced' : 'Last cached check: problems found'}</h2>
              <p className="text-sm text-subtle">
                {sys.ledger.entries.toLocaleString()} entries checked {ago(sys.ledger.checkedAt)} ({new Date(sys.ledger.checkedAt).toLocaleString()}).
                Run an integrity check to inspect the latest entries ({sys.entriesCount.toLocaleString()} stored).
              </p>
            </>
          ) : (
            <>
              <h2 className="text-xl font-extrabold">Integrity check runs on demand</h2>
              <p className="text-sm text-subtle">
                Full ledger scans verify every transaction nets to zero and every running balance matches its immutable entries
                {sys ? ` (${sys.entriesCount.toLocaleString()} entries stored)` : ''}.
              </p>
            </>
          )}
        </div>
        <Button className="ml-auto" loading={runCheck.isPending} onClick={() => runCheck.mutate()}>
          {runCheck.isPending ? 'Checking…' : 'Run integrity check'}
        </Button>
      </Card>

      {o && (
        <Card className="grid grid-cols-2 gap-5 p-6 lg:grid-cols-4">
          <Stat label="House Naira" value={ngn(o.liquidity.ngn)} sub="liquidity to pay out" />
          <Stat label="Fees booked" value={ngn(o.feesNgn)} />
          {o.liquidity.crypto.map((c) => <Stat key={c.symbol} label={`House ${c.symbol}`} value={c.amount} />)}
        </Card>
      )}

      {v && (
        <>
          <Card className="p-5">
            <h3 className="mb-3 font-extrabold">Transactions that do not net to zero <Badge kind={v.unbalanced.length ? 'bad' : 'good'}>{v.unbalanced.length}</Badge></h3>
            {v.unbalanced.length === 0 ? <Empty title="None" body="Every transaction debits and credits the same amount." /> : (
              <div className="divide-y divide-line">{v.unbalanced.map((u) => <div key={u.txn_id + u.asset} className="mono py-2 text-xs">{u.txn_id} · {u.asset} · off by {u.net}</div>)}</div>
            )}
          </Card>
          <Card className="p-5">
            <h3 className="mb-3 font-extrabold">Balances that disagree with their entries <Badge kind={v.mismatched.length ? 'bad' : 'good'}>{v.mismatched.length}</Badge></h3>
            {v.mismatched.length === 0 ? <Empty title="None" body="Every running balance equals the sum of its entries." /> : (
              <div className="divide-y divide-line">{v.mismatched.map((m) => <div key={m.owner + m.asset} className="mono py-2 text-xs">{m.owner} · {m.asset} · computed {m.computed} vs stored {m.cached}</div>)}</div>
            )}
          </Card>
        </>
      )}
    </div>
  )
}
