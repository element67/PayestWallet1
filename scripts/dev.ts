/**
 * Development launcher: runs database migrations first, then starts the background worker and Next.js dev server.
 * Both child processes stop together when this process exits.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'

const webPort = Number(process.env.WEB_PORT ?? process.env.PORT ?? 5173)

if (process.env.TURSO_DATABASE_URL) {
  const mig = spawnSync('bun', ['run', 'scripts/db-migrate.ts'], { stdio: 'inherit' })
  if (mig.status !== 0) process.exit(mig.status ?? 1)
}

const env = { ...process.env, AUTO_MIGRATE: process.env.AUTO_MIGRATE ?? 'true' }
const children: ChildProcess[] = []

children.push(spawn('bun', ['worker/index.ts'], { stdio: 'inherit', env }))
children.push(spawn('bunx', ['next', 'dev', '-H', '0.0.0.0', '-p', String(webPort)], { stdio: 'inherit', env }))

const stop = () => {
  for (const c of children) c.kill()
}
process.once('exit', stop)
process.once('SIGINT', () => (stop(), process.exit(0)))
process.once('SIGTERM', () => (stop(), process.exit(0)))
children[children.length - 1].once('exit', (code) => (stop(), process.exit(code ?? 0)))
