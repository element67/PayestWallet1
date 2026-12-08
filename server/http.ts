/** Minimal router: cookie/Bearer auth, CSRF origin checks, hierarchical RBAC, rate limiting, uniform JSON. */
import { ZodError, type ZodType } from 'zod'
import { CONFIG } from './config'
import { HttpError, hasRole, userFromToken, type Role, type User } from './auth'
import { InsufficientFunds } from './ledger'
import { MoneyError } from './money'
import { rateLimit } from './security'
import { alert, audit } from './db'

export type Access = 'public' | Role
export const SESSION_COOKIE = 'payest_session'

export interface Ctx {
  req: Request
  url: URL
  params: Record<string, string>
  user: User
  token: string
  ip: string
  raw: string
}

interface Route {
  method: string
  re: RegExp
  keys: string[]
  access: Access
  limit: [number, number]
  handler: (c: Ctx) => unknown | Promise<unknown>
}

const routes: Route[] = []
const MAX_BODY = 64 * 1024
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS'])

export function route(method: string, path: string, access: Access, handler: Route['handler'], limit: [number, number] = [120, 60_000]) {
  const keys: string[] = []
  const re = new RegExp(`^${path.replace(/:(\w+)/g, (_, k: string) => (keys.push(k), '([^/]+)'))}$`)
  routes.push({ method, re, keys, access, limit, handler })
}

const PRIVATE_PEER = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|fc|fd|::ffff:(127\.|10\.|192\.168\.))/i

/**
 * The address used for rate limiting and audit logs. X-Forwarded-For is client-controlled, so it is read only when
 * TRUST_PROXY=true AND the direct peer is a private or loopback address (a proxy in front of us). The client is the
 * entry TRUSTED_PROXY_HOPS from the right: anything a caller prepends to the header sits to its left and is ignored.
 */
export function clientIp(headers: Headers, peer: string | undefined, opts: { trustProxy: boolean; hops: number } = { trustProxy: CONFIG.trustProxy, hops: CONFIG.trustedProxyHops }): string {
  if (opts.trustProxy && peer && PRIVATE_PEER.test(peer)) {
    const hops = (headers.get('x-forwarded-for') ?? '').split(',').map((h) => h.trim()).filter(Boolean)
    const hit = hops[hops.length - opts.hops]
    if (hit) return hit
  }
  return peer || 'unknown'
}

/**
 * Rejects browser requests that come from another site. Browsers always send Sec-Fetch-Site and a page cannot forge it,
 * so a cross-site page cannot mint or abuse a cookie session here. Requests without the header (curl, server-to-server) pass.
 * The Origin header is not compared with Host: a dev proxy rewrites Host, which would block the real app.
 */
export function assertSameOrigin(req: Request) {
  const site = req.headers.get('sec-fetch-site')
  if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site requests are not allowed here')
}

/** Extracts a single cookie value from a `Cookie` header without throwing on malformed input. */
export function readCookie(header: string | null, name: string): string {
  if (!header) return ''
  const parts = header.split(';')
  for (const part of parts) {
    const eq = part.indexOf('=')
    if (eq === -1) continue
    const key = part.slice(0, eq).trim()
    if (key === name) return part.slice(eq + 1).trim()
  }
  return ''
}

/** True when the incoming request arrived over HTTPS (respecting `X-Forwarded-Proto` only behind a trusted proxy). */
export function isSecureRequest(req: Request): boolean {
  if (CONFIG.trustProxy) {
    const proto = (req.headers.get('x-forwarded-proto') ?? '').split(',')[0]?.trim().toLowerCase()
    if (proto === 'https') return true
    if (proto === 'http') return false
  }
  try {
    const url = new URL(req.url)
    if (url.protocol === 'https:') return true
    if (url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]') return false
  } catch {
    return false
  }
  return false
}

export function sessionCookie(token: string, ttlMs: number, req: Request): string {
  const maxAge = Math.max(0, Math.floor(ttlMs / 1000))
  const secure = isSecureRequest(req) ? '; Secure' : ''
  return `${SESSION_COOKIE}=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`
}

export function clearSessionCookie(req: Request): string {
  const secure = isSecureRequest(req) ? '; Secure' : ''
  return `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${secure}`
}

export function body<T>(c: Ctx, schema: ZodType<T>): T {
  let json: unknown = {}
  if (c.raw) {
    try {
      json = JSON.parse(c.raw)
    } catch {
      throw new HttpError(400, 'Request body must be valid JSON')
    }
  }
  return schema.parse(json)
}

const SECURITY_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

const json = (status: number, data: unknown, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { ...SECURITY_HEADERS, ...extra } })

export function jsonWithCookie(data: unknown, cookie: string, status = 200): Response {
  return json(status, data, { 'set-cookie': cookie })
}

/** Failed and unauthorized requests are written to the audit log, at most once a minute per caller, path and status. */
const deniedSeen = new Map<string, number>()
async function logDenied(status: number, path: string, ip: string, userId: string | null, reason: string) {
  const key = `${userId ?? ip}|${path}|${status}`
  const t = Date.now()
  if ((deniedSeen.get(key) ?? 0) > t - 60_000) return
  if (deniedSeen.size > 5000) deniedSeen.clear()
  deniedSeen.set(key, t)
  await audit(userId, 'security.request_denied', `${status} ${path}`, undefined, { ip, reason })
}

export async function handle(req: Request, ip: string): Promise<Response> {
  const url = new URL(req.url)
  let who: string | null = null
  try {
    for (const r of routes) {
      if (r.method !== req.method) continue
      const m = r.re.exec(url.pathname)
      if (!m) continue
      // Coarse per-IP bucket first (cheap, before any database work), then a per-user bucket per route.
      const ipCap = rateLimit(`ip:${ip}`, 900, 60_000)
      if (!ipCap.ok) return json(429, { error: 'Too many requests. Slow down.' }, { 'retry-after': String(ipCap.retryAfterSec) })
      const auth = req.headers.get('authorization')
      const hasBearer = Boolean(auth?.startsWith('Bearer '))
      const token = hasBearer ? auth!.slice(7).trim() : readCookie(req.headers.get('cookie'), SESSION_COOKIE)
      const viaCookie = !hasBearer && Boolean(token)
      const user = await userFromToken(token)
      who = user?.id ?? null
      // CSRF protection for state-changing requests authenticated via the HttpOnly session cookie.
      if (viaCookie && token && !SAFE_METHODS.has(req.method) && !url.pathname.startsWith('/api/webhooks/')) {
        assertSameOrigin(req)
      }
      const rl = rateLimit(`${user?.id ?? ip}:${r.method}:${r.re.source}`, r.limit[0], r.limit[1])
      if (!rl.ok) {
        await logDenied(429, url.pathname, ip, who, 'rate limit')
        return json(429, { error: 'Too many requests. Slow down.' }, { 'retry-after': String(rl.retryAfterSec) })
      }
      if (r.access !== 'public' && !user) {
        await logDenied(401, url.pathname, ip, null, token ? 'invalid or expired session' : 'no session')
        return json(401, { error: 'Sign in required' })
      }
      if (r.access !== 'public' && r.access !== 'user' && !hasRole(user, r.access)) {
        await alert('warning', 'rbac', `Blocked non-${r.access} access`, `${url.pathname} by ${user?.email ?? user?.id}`, user?.id)
        await logDenied(403, url.pathname, ip, who, `requires ${r.access}`)
        return json(403, { error: `Insufficient permissions (${r.access} access required)` })
      }
      const raw = req.method === 'GET' || req.method === 'DELETE' ? '' : await req.text()
      if (raw.length > MAX_BODY) return json(413, { error: 'Request too large' })
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]))
      const out = await r.handler({ req, url, params, user: user as User, token, ip, raw })
      return out instanceof Response ? out : json(200, out ?? { ok: true })
    }
    return json(404, { error: 'Not found' })
  } catch (e) {
    if (e instanceof HttpError) {
      if (who && [403, 404, 423].includes(e.status)) await logDenied(e.status, url.pathname, ip, who, e.message)
      return json(e.status, { error: e.message, ...e.extra })
    }
    if (e instanceof ZodError) return json(400, { error: e.issues[0]?.message ?? 'Invalid request', field: e.issues[0]?.path.join('.') })
    if (e instanceof MoneyError) return json(400, { error: e.message })
    if (e instanceof InsufficientFunds) return json(400, { error: e.message })
    console.error('[api] unhandled', url.pathname, e instanceof Error ? e.stack : e)
    return json(500, { error: 'Something went wrong on our side' })
  }
}
