import { useState } from 'react'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { api, hasMinRole, type Role } from '@/lib/api'
import { ago, ngn } from '@/lib/format'
import { useSession } from '@/lib/session'
import { Badge, Button, Card, Empty, ListSkeleton } from '../ui'

const ROLE_OPTIONS: Role[] = ['user', 'support', 'ops', 'admin', 'founder']
const RANK: Record<Role, number> = { user: 0, support: 1, ops: 2, admin: 3, founder: 4 }
const LIMIT = 50

interface U {
  id: string
  email: string | null
  name: string
  username?: string | null
  role: Role
  kycTier: number
  status: string
  devPreview: boolean
  createdAt: number
  ngn: string
  orders: number
}

interface UsersResponse {
  users: U[]
  total: number
  limit: number
  offset: number
}

export function UsersPanel() {
  const qc = useQueryClient()
  const { user: actor } = useSession()
  const isFounder = actor?.role === 'founder'
  const canManage = actor ? hasMinRole(actor.role, 'ops') : false
  const actorRank = actor ? (RANK[actor.role] ?? 0) : 0

  const [q, setQ] = useState('')
  const [roleFilter, setRoleFilter] = useState<string>('')
  const [offset, setOffset] = useState(0)

  const { data, isFetching } = useQuery({
    queryKey: ['admin-users', q.trim(), roleFilter, offset],
    queryFn: () => {
      const params = new URLSearchParams({ limit: String(LIMIT), offset: String(offset) })
      if (q.trim()) params.set('q', q.trim())
      if (roleFilter) params.set('role', roleFilter)
      return api<UsersResponse>(`/api/admin/users?${params.toString()}`)
    },
    placeholderData: keepPreviousData,
  })

  const patch = useMutation({
    mutationFn: (v: { id: string; status?: string; kycTier?: number }) =>
      api(`/api/admin/users/${v.id}`, { method: 'PATCH', body: { status: v.status, kycTier: v.kycTier } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-users'] })
      toast.success('Account updated')
    },
    onError: (e) => toast.error(e.message),
  })

  const changeRole = useMutation({
    mutationFn: (v: { id: string; role: Role }) =>
      api(`/api/admin/users/${v.id}/role`, { method: 'PATCH', body: { role: v.role } }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['admin-users'] })
      toast.success('Role updated and audited')
    },
    onError: (e) => toast.error(e.message),
  })

  if (!data) return <ListSkeleton rows={5} label="Loading users" />

  const users = data.users
  const total = data.total ?? users.length
  const start = total === 0 ? 0 : offset + 1
  const end = Math.min(offset + users.length, total)
  const canPrev = offset > 0
  const canNext = offset + LIMIT < total

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          aria-label="Search users"
          value={q}
          onChange={(e) => { setQ(e.target.value); setOffset(0) }}
          placeholder="Search email, name, or username…"
          className="min-h-11 min-w-56 flex-1 rounded-2xl border border-outline bg-surface-strong px-4 text-sm font-semibold text-ink placeholder:text-subtle"
        />
        <select
          aria-label="Filter by role"
          value={roleFilter}
          onChange={(e) => { setRoleFilter(e.target.value); setOffset(0) }}
          className="min-h-11 rounded-2xl border border-outline bg-surface-strong px-3 text-sm font-semibold text-ink"
        >
          <option value="">All roles</option>
          {ROLE_OPTIONS.map((r) => <option key={r} value={r}>{r}</option>)}
        </select>
      </div>

      <Card className="overflow-hidden p-2">
        {users.length === 0 && <Empty title={q.trim() || roleFilter ? 'No matching users' : 'No users yet'} />}
        {users.map((u) => {
          const canToggleStatus = canManage && u.role !== 'founder' && actorRank > (RANK[u.role] ?? 0)
          return (
            <div key={u.id} className="flex flex-wrap items-center justify-between gap-3 rounded-2xl px-4 py-3 hover:bg-muted">
              <div className="min-w-0">
                <div className="truncate text-sm font-semibold">
                  {u.name}{' '}
                  <span className="font-normal text-subtle">{u.email ?? 'Wallet account'}</span>
                  {u.username && <span className="ml-1 text-xs font-normal text-subtle">@{u.username}</span>}
                </div>
                <div className="num text-xs text-subtle">Joined {ago(u.createdAt)} · {u.orders} orders · wallet {ngn(u.ngn)}</div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {u.devPreview && <Badge kind="sandbox">Preview</Badge>}
                {isFounder ? (
                  <select
                    aria-label={`Role for ${u.name}`}
                    value={u.role}
                    disabled={changeRole.isPending}
                    onChange={(e) => changeRole.mutate({ id: u.id, role: e.target.value as Role })}
                    className="min-h-10 rounded-xl border border-line bg-surface-strong px-2 text-xs font-semibold text-ink"
                  >
                    {ROLE_OPTIONS.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                ) : (
                  <Badge kind={u.role === 'founder' ? 'live' : 'info'}>{u.role}</Badge>
                )}
                <Badge kind={u.status === 'active' ? 'good' : 'bad'}>{u.status}</Badge>
                {canManage && (
                  <select
                    aria-label={`KYC tier for ${u.name}`}
                    value={u.kycTier}
                    onChange={(e) => patch.mutate({ id: u.id, kycTier: Number(e.target.value) })}
                    className="min-h-10 rounded-xl border border-line bg-surface-strong px-2 text-xs font-semibold text-ink"
                  >
                    {[1, 2, 3].map((t) => <option key={t} value={t}>Tier {t}</option>)}
                  </select>
                )}
                {canToggleStatus && (
                  <Button
                    variant={u.status === 'active' ? 'ghost' : 'soft'}
                    className="!min-h-10 !px-3 text-xs"
                    onClick={() => patch.mutate({ id: u.id, status: u.status === 'active' ? 'suspended' : 'active' })}
                  >
                    {u.status === 'active' ? 'Suspend' : 'Reinstate'}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </Card>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-subtle">
        <span>Showing {start}–{end} of {total.toLocaleString()} {isFetching ? '· updating…' : ''}</span>
        <div className="flex items-center gap-2">
          <Button variant="soft" className="!min-h-9 !px-3 text-xs" disabled={!canPrev} onClick={() => setOffset((o) => Math.max(0, o - LIMIT))}>
            Previous
          </Button>
          <Button variant="soft" className="!min-h-9 !px-3 text-xs" disabled={!canNext} onClick={() => setOffset((o) => o + LIMIT)}>
            Next
          </Button>
        </div>
      </div>
    </div>
  )
}
