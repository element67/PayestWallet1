-- Idempotent overhaul migration for both fresh and legacy libSQL (Turso) databases.
-- Adds federated/wallet auth identities and SIWE nonces, ensures worker lock table and ledger immutability
-- triggers exist, and drops retired tables.

CREATE TABLE IF NOT EXISTS user_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT,
  verified_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (provider, subject)
);
CREATE INDEX IF NOT EXISTS idx_identities_user ON user_identities(user_id);

CREATE TABLE IF NOT EXISTS auth_nonces (
  nonce TEXT PRIMARY KEY,
  ip TEXT,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_nonces_exp ON auth_nonces(expires_at);

CREATE TABLE IF NOT EXISTS process_locks (
  name TEXT PRIMARY KEY,
  holder TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL DEFAULT 0
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;

DROP TABLE IF EXISTS dex_ops;
DROP TABLE IF EXISTS bridge_ops;
DROP TABLE IF EXISTS swap_ops;
DROP TABLE IF EXISTS balances;
DROP TABLE IF EXISTS bills_orders;
DROP TABLE IF EXISTS shop_products;
DROP TABLE IF EXISTS flight_seats;
DROP TABLE IF EXISTS inventory_holds;

CREATE TRIGGER IF NOT EXISTS ledger_no_update
BEFORE UPDATE ON ledger_entries
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'ledger entries are immutable');
END;

CREATE TRIGGER IF NOT EXISTS ledger_no_delete
BEFORE DELETE ON ledger_entries
FOR EACH ROW
BEGIN
  SELECT RAISE(ABORT, 'ledger entries are immutable');
END;
