/** Applies the native libSQL migration files in db/migrations once each, in order. Safe to run repeatedly. */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { Client } from '@libsql/client'

async function ensureLegacyColumns(client: Client): Promise<void> {
  const sessionCols = await client.execute('PRAGMA table_info(sessions)')
  if (sessionCols.rows.length > 0 && !sessionCols.rows.some((r) => String(r.name) === 'auth_method')) {
    await client.execute("ALTER TABLE sessions ADD COLUMN auth_method TEXT NOT NULL DEFAULT 'password'")
  }
}

export async function applyMigrations(client: Client): Promise<string[]> {
  const dir = path.join(process.cwd(), 'db', 'migrations')
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  await client.execute('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)')
  const done = new Set((await client.execute('SELECT name FROM schema_migrations')).rows.map((r) => String(r.name)))
  const applied: string[] = []
  for (const f of files) {
    if (done.has(f)) continue
    await client.executeMultiple(readFileSync(path.join(dir, f), 'utf8'))
    await client.execute({ sql: 'INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)', args: [f, Date.now()] })
    applied.push(f)
  }
  await ensureLegacyColumns(client)
  return applied
}
