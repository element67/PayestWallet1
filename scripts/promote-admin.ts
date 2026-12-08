/**
 * Operator CLI for promoting an existing user or bootstrapping a first-time admin/founder account
 * without storing plaintext passwords in .env.
 *
 * Usage:
 *   bun run admin:promote <email-or-userId> [role]
 *   bun run admin:promote --create --email <email> --name <name> [--password <password>] [--role <role>]
 *
 * Allowed roles: user | support | ops | admin | founder (default: founder).
 */
import { createInterface } from 'node:readline/promises'
import { audit, closeDb, get, initDb, now, run, uid } from '../server/db'
import { hashSecret } from '../server/security'

const ALLOWED_ROLES = ['user', 'support', 'ops', 'admin', 'founder'] as const
type Role = (typeof ALLOWED_ROLES)[number]

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]{2,}$/
const MIN_PASSWORD_LEN = 10

function isRole(v: string): v is Role {
  return (ALLOWED_ROLES as readonly string[]).includes(v)
}

function printUsage(): void {
  console.error(
    [
      'Usage:',
      '  bun run admin:promote <email-or-userId> [role]',
      '  bun run admin:promote --create --email <email> --name <name> [--password <password>] [--role <role>]',
      '',
      `Allowed roles: ${ALLOWED_ROLES.join(' | ')} (default: founder)`,
    ].join('\n'),
  )
}

async function promptSecret(label: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error('Password is required in non-interactive mode (pass --password <password>).')
  }
  if (typeof process.stdin.setRawMode !== 'function') {
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
      return await rl.question(label)
    } finally {
      rl.close()
    }
  }
  return await new Promise<string>((resolve, reject) => {
    const stdin = process.stdin
    const stderr = process.stderr
    stderr.write(label)
    const wasRaw = stdin.isRaw
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    let buf = ''
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.setRawMode(Boolean(wasRaw))
      stdin.pause()
      stderr.write('\n')
    }
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup()
          resolve(buf)
          return
        }
        if (ch === '\u0003') {
          cleanup()
          reject(new Error('Aborted by user.'))
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1)
        } else {
          buf += ch
        }
      }
    }
    stdin.on('data', onData)
  })
}

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag)
  if (idx === -1) return undefined
  const val = args[idx + 1]
  if (!val || val.startsWith('--')) throw new Error(`Missing value for ${flag}`)
  return val
}

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    printUsage()
    process.exit(args.length === 0 ? 1 : 0)
  }

  const createMode = args.includes('--create')
  await initDb({ migrate: false })
  try {
    if (createMode) {
      const rawEmail = readFlag(args, '--email')
      const rawName = readFlag(args, '--name')
      const roleArg = readFlag(args, '--role') ?? 'founder'
      if (!isRole(roleArg)) {
        throw new Error(`Invalid role "${roleArg}". Allowed: ${ALLOWED_ROLES.join(', ')}`)
      }
      const email = rawEmail?.trim().toLowerCase() ?? ''
      if (!EMAIL_RE.test(email)) throw new Error('A valid --email address is required.')
      const name = rawName?.trim() ?? ''
      if (name.length < 1 || name.length > 120) throw new Error('--name must be between 1 and 120 characters.')

      const existing = await get<{ id: string }>('SELECT id FROM users WHERE lower(email)=? LIMIT 1', email)
      if (existing) throw new Error(`A user with that email already exists (${existing.id}). Promote them without --create.`)

      const password = readFlag(args, '--password') ?? (await promptSecret(`Password (min ${MIN_PASSWORD_LEN} chars): `))
      if (password.length < MIN_PASSWORD_LEN) {
        throw new Error(`Password must be at least ${MIN_PASSWORD_LEN} characters.`)
      }

      const id = uid('usr')
      const passwordHash = await hashSecret(password)
      const kycTier = roleArg === 'founder' || roleArg === 'admin' ? 2 : 1
      await run(
        'INSERT INTO users(id, email, name, password_hash, role, kyc_tier, status, dev_preview, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
        id,
        email,
        name,
        passwordHash,
        roleArg,
        kycTier,
        'active',
        0,
        now(),
      )
      await audit(null, 'cli.role_change', id, null, { email, role: roleArg, created: true })
      console.log(`Created ${roleArg} user ${id} (${email}).`)
      return
    }

    const [identifier, roleArg = 'founder'] = args
    if (!identifier || identifier.startsWith('--')) {
      printUsage()
      process.exit(1)
    }
    if (!isRole(roleArg)) {
      throw new Error(`Invalid role "${roleArg}". Allowed: ${ALLOWED_ROLES.join(', ')}`)
    }

    const user = await get<{ id: string; email: string | null; name: string; role: string }>(
      'SELECT id, email, name, role FROM users WHERE id=? OR lower(email)=? LIMIT 1',
      identifier.trim(),
      identifier.trim().toLowerCase(),
    )
    if (!user) throw new Error(`No user found matching "${identifier}".`)

    const beforeRole = user.role
    if (beforeRole === roleArg) {
      console.log(`User ${user.id}${user.email ? ` (${user.email})` : ''} already has role "${roleArg}".`)
      return
    }

    await run('UPDATE users SET role=? WHERE id=?', roleArg, user.id)
    await audit(null, 'cli.role_change', user.id, { role: beforeRole }, { role: roleArg })
    console.log(`Updated user ${user.id}${user.email ? ` (${user.email})` : ''}: ${beforeRole} -> ${roleArg}.`)
  } finally {
    await closeDb()
  }
}

try {
  await main()
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
}
