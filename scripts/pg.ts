/** Direct libSQL (Turso or local file:) access for operator and integration scripts (never prints credentials). */
import { createClient, type Client, type InValue } from '@libsql/client'

let client: Client | null = null

function getClient(): Client {
  if (client) return client
  const url = process.env.TURSO_DATABASE_URL
  if (!url) throw new Error('TURSO_DATABASE_URL is not set. Use the libsql URL from `turso db show --url`.')
  if (/^postgres(ql)?:/i.test(url)) {
    throw new Error('TURSO_DATABASE_URL must be a libSQL URL (libsql://….turso.io or file:…), not a Postgres connection string.')
  }
  client = createClient({ url, authToken: process.env.TURSO_AUTH_TOKEN || undefined })
  return client
}

export const sql = {
  async unsafe(text: string, params: InValue[] = []): Promise<Record<string, unknown>[]> {
    const rs = await getClient().execute({ sql: text, args: params })
    return rs.rows.map((row) => {
      const out: Record<string, unknown> = {}
      for (let i = 0; i < rs.columns.length; i++) out[rs.columns[i]] = row[i]
      return out
    })
  },
  end(): void {
    if (client) {
      client.close()
      client = null
    }
  },
}
