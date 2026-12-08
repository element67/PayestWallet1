/** Applies the native libSQL migrations in db/migrations to TURSO_DATABASE_URL. Safe to run repeatedly. */
import { closeDb, getLastAppliedMigrations, initDb } from '../server/db'

if (!process.env.TURSO_DATABASE_URL) {
  console.error('TURSO_DATABASE_URL is not set. Use the libsql URL from `turso db show --url`, then run this again.')
  process.exit(1)
}

try {
  await initDb({ migrate: true })
  const applied = getLastAppliedMigrations()
  console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date.')
} finally {
  await closeDb()
}
