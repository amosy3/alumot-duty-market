// The Worker creates and upgrades its own tables, so deploying needs no manual SQL step.
// Each migration is a list of single statements, run together in one D1 batch (one transaction).

const V1: string[] = [
  `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,

  `CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auth_uid TEXT NOT NULL UNIQUE,
    email TEXT NOT NULL,
    full_name TEXT NOT NULL DEFAULT '',
    branch TEXT,
    rank TEXT,
    service_status TEXT,
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','officer','admin')),
    status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','pending','active','rejected','left')),
    bankrupt_since TEXT,
    created_at TEXT NOT NULL,
    approved_at TEXT,
    left_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS users_status ON users(status)`,

  `CREATE TABLE IF NOT EXISTS lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('branch','rank','service_status')),
    value TEXT NOT NULL,
    sort INTEGER NOT NULL DEFAULT 0,
    UNIQUE(kind, value)
  )`,

  `CREATE TABLE IF NOT EXISTS duty_types (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE,
    opening_price_cents INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0
  )`,

  `CREATE TABLE IF NOT EXISTS exemptions (
    user_id INTEGER NOT NULL REFERENCES users(id),
    duty_type_id INTEGER NOT NULL REFERENCES duty_types(id),
    status TEXT NOT NULL CHECK (status IN ('requested','approved')),
    PRIMARY KEY (user_id, duty_type_id)
  )`,

  `CREATE TABLE IF NOT EXISTS auto_bids (
    user_id INTEGER NOT NULL REFERENCES users(id),
    duty_type_id INTEGER NOT NULL REFERENCES duty_types(id),
    amount INTEGER NOT NULL CHECK (amount >= 0),
    enabled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, duty_type_id)
  )`,

  // status: open -> closing -> closed (-> voiding -> void), or open -> cancelled.
  // lock holds the token of whoever is closing or voiding, so two closers can never both pay out.
  `CREATE TABLE IF NOT EXISTS auctions (
    id TEXT PRIMARY KEY,
    duty_type_id INTEGER NOT NULL REFERENCES duty_types(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    duty_start TEXT,
    duty_end TEXT,
    deadline TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('open','closing','closed','cancelled','voiding','void')),
    method TEXT CHECK (method IN ('auction','forced','lottery')),
    winner_id INTEGER REFERENCES users(id),
    price_cents INTEGER,
    note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL,
    closed_at TEXT,
    lock TEXT,
    locked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS auctions_status_deadline ON auctions(status, deadline)`,
  `CREATE INDEX IF NOT EXISTS auctions_type_closed ON auctions(duty_type_id, status, closed_at)`,

  `CREATE TABLE IF NOT EXISTS auction_pool (
    auction_id TEXT NOT NULL REFERENCES auctions(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    PRIMARY KEY (auction_id, user_id)
  )`,
  `CREATE INDEX IF NOT EXISTS auction_pool_user ON auction_pool(user_id)`,

  `CREATE TABLE IF NOT EXISTS bids (
    auction_id TEXT NOT NULL REFERENCES auctions(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER NOT NULL CHECK (amount >= 0),
    source TEXT NOT NULL CHECK (source IN ('manual','auto')),
    updated_at TEXT NOT NULL,
    PRIMARY KEY (auction_id, user_id)
  )`,

  // Every change to a balance is a row here. A balance is the sum of its rows.
  `CREATE TABLE IF NOT EXISTS ledger (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('grant','win','share','leave','adjust','void')),
    auction_id TEXT REFERENCES auctions(id),
    note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id)`,
  `CREATE INDEX IF NOT EXISTS ledger_auction ON ledger(auction_id)`,

  // Starting values, taken from the previous version. Admins can edit them in Settings.
  ...seedList('branch', ['פרדס', 'אבן מתגלגלת', 'התרעה', 'לשכה', 'אוטונומיה ורובוק', 'עיצוב הכח']),
  ...seedList('rank', ['טוראי', 'רבט', 'סמל', 'סמר', 'סגם', 'סגן', 'סרן', 'רסן', 'סאל', 'אלם', 'קמא']),
  ...seedList('service_status', ['קבע', 'חובה']),
  ...[
    'הגנם קבע',
    'תורנות ראיונות',
    'תורנות גנרית',
    'שמירה (שבת)',
    'שמירה (שבת) - עתודה',
    'מפקד קברים - עתודה',
  ].map((name, i) => `INSERT OR IGNORE INTO duty_types (name, sort) VALUES (${sql(name)}, ${i})`),
];

function sql(s: string): string {
  return `'${s.replace(/'/g, "''")}'`;
}

function seedList(kind: string, values: string[]): string[] {
  return values.map((v, i) => `INSERT OR IGNORE INTO lists (kind, value, sort) VALUES ('${kind}', ${sql(v)}, ${i})`);
}

// v2: exemptions are written as free text when joining; staff mark exempt duty types separately.
const V2: string[] = [`ALTER TABLE users ADD COLUMN exemption_note TEXT NOT NULL DEFAULT ''`];

// v3: email notices. Each user can turn them off; notices wait in an outbox until sent.
const V3: string[] = [
  `ALTER TABLE users ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('open','added','closed','cancelled','void')),
    auction_id TEXT NOT NULL,
    user_ids TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    next_at TEXT NOT NULL,
    claim TEXT,
    claimed_at TEXT,
    done_at TEXT,
    last_error TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(status, next_at)`,
];

// v4: every auction keeps its own opening price. Staff can change it when opening; existing auctions keep their type's price.
const V4: string[] = [
  `ALTER TABLE auctions ADD COLUMN opening_price_cents INTEGER`,
  `UPDATE auctions SET opening_price_cents = (SELECT d.opening_price_cents FROM duty_types d WHERE d.id = auctions.duty_type_id)
   WHERE opening_price_cents IS NULL`,
];

// v5: one personal message per recipient; each notice remembers who already got it, so a retry never sends twice.
const V5: string[] = [`ALTER TABLE outbox ADD COLUMN done_to TEXT NOT NULL DEFAULT '[]'`];

export const MIGRATIONS: string[][] = [V1, V2, V3, V4, V5];

let ready: Promise<void> | null = null;

/** Brings the database up to the latest schema. Runs once per Worker instance. */
export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = migrate(db).catch((err) => {
      ready = null; // retry on the next request
      throw err;
    });
  }
  return ready;
}

async function migrate(db: D1Database): Promise<void> {
  let version = 0;
  try {
    const row = await db.prepare(`SELECT value FROM meta WHERE key = 'schema_version'`).first<{ value: string }>();
    version = row ? Number(row.value) : 0;
  } catch {
    version = 0; // meta table does not exist yet
  }
  for (let v = version; v < MIGRATIONS.length; v++) {
    const statements = MIGRATIONS[v].map((s) => db.prepare(s));
    statements.push(
      db
        .prepare(
          `INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .bind(String(v + 1)),
    );
    await db.batch(statements);
  }
}
