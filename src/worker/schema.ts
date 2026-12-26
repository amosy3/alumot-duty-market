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

// v6: duty handovers. The duty moves with its price (and an optional bonus) to someone from the pool.
// SQLite cannot widen a CHECK, so ledger and outbox are rebuilt with the new kinds; every row keeps its id.
const V6: string[] = [
  `ALTER TABLE auctions ADD COLUMN assignee_id INTEGER REFERENCES users(id)`,
  `CREATE TABLE IF NOT EXISTS handovers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id TEXT NOT NULL REFERENCES auctions(id),
    from_user INTEGER NOT NULL REFERENCES users(id),
    target_user INTEGER REFERENCES users(id),
    to_user INTEGER REFERENCES users(id),
    bonus_cents INTEGER NOT NULL DEFAULT 0 CHECK (bonus_cents >= 0),
    price_cents INTEGER,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','done','declined','cancelled','expired','undone')),
    by_staff INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by INTEGER REFERENCES users(id),
    undone_at TEXT,
    undone_by INTEGER REFERENCES users(id)
  )`,
  `CREATE INDEX IF NOT EXISTS handovers_auction ON handovers(auction_id, status)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS handovers_one_open ON handovers(auction_id) WHERE status = 'open'`,
  `CREATE TABLE ledger_v6 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount_cents INTEGER NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('grant','win','share','leave','adjust','void','handover','bonus')),
    auction_id TEXT REFERENCES auctions(id),
    handover_id INTEGER REFERENCES handovers(id),
    note TEXT,
    created_by INTEGER REFERENCES users(id),
    created_at TEXT NOT NULL
  )`,
  `INSERT INTO ledger_v6 (id, user_id, amount_cents, kind, auction_id, note, created_by, created_at)
   SELECT id, user_id, amount_cents, kind, auction_id, note, created_by, created_at FROM ledger`,
  `DROP TABLE ledger`,
  `ALTER TABLE ledger_v6 RENAME TO ledger`,
  `CREATE INDEX IF NOT EXISTS ledger_user ON ledger(user_id)`,
  `CREATE INDEX IF NOT EXISTS ledger_auction ON ledger(auction_id)`,
  `CREATE TABLE outbox_v6 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    dedupe TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('open','added','closed','cancelled','void','swap_offer','swap_done','swap_declined','swap_undone')),
    auction_id TEXT NOT NULL,
    handover_id INTEGER,
    user_ids TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    next_at TEXT NOT NULL,
    claim TEXT,
    claimed_at TEXT,
    done_at TEXT,
    last_error TEXT,
    done_to TEXT NOT NULL DEFAULT '[]'
  )`,
  `INSERT INTO outbox_v6 (id, dedupe, kind, auction_id, user_ids, status, attempts, created_at, next_at, claim, claimed_at, done_at, last_error, done_to)
   SELECT id, dedupe, kind, auction_id, user_ids, status, attempts, created_at, next_at, claim, claimed_at, done_at, last_error, done_to FROM outbox`,
  `DROP TABLE outbox`,
  `ALTER TABLE outbox_v6 RENAME TO outbox`,
  `CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(status, next_at)`,
];

// v7: the site's own email verification, sent from its own address (Firebase's emails were not always arriving).
// Keyed by the Firebase account, because an unverified account has no users row yet.
const V7: string[] = [
  `CREATE TABLE IF NOT EXISTS email_checks (
    auth_uid TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    token_hash TEXT,
    expires_at TEXT,
    sent_at TEXT,
    sends INTEGER NOT NULL DEFAULT 0,
    sends_day TEXT,
    verified_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS email_checks_token ON email_checks(token_hash) WHERE token_hash IS NOT NULL`,
];

// v8: what happened to each verification email, so staff (and the site's own check) can see why one did not
// arrive, and staff can confirm an address by hand.
const V8: string[] = [
  `ALTER TABLE email_checks ADD COLUMN created_at TEXT`,
  `ALTER TABLE email_checks ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE email_checks ADD COLUMN last_result TEXT`,
  `ALTER TABLE email_checks ADD COLUMN last_error TEXT`,
  `ALTER TABLE email_checks ADD COLUMN verified_by INTEGER REFERENCES users(id)`,
  `UPDATE email_checks SET created_at = COALESCE(sent_at, verified_at)`,
];

// v9: the opening price is the most a duty can cost. Bids already above it in open auctions come down to it (bids
// only ever go down). Staff may put someone exempt in a pool on purpose; the pool remembers that it was deliberate.
const V9: string[] = [
  `UPDATE bids SET amount = (SELECT a.opening_price_cents / 100 FROM auctions a WHERE a.id = bids.auction_id)
   WHERE EXISTS (SELECT 1 FROM auctions a WHERE a.id = bids.auction_id AND a.status = 'open'
     AND a.opening_price_cents IS NOT NULL AND bids.amount * 100 > a.opening_price_cents)`,
  `ALTER TABLE auction_pool ADD COLUMN exempt_ok INTEGER NOT NULL DEFAULT 0`,
];

// v10: what browsers report: errors the app ran into, and the connection check (/check), so a problem someone
// has on their own computer can be seen without asking them what is on the screen.
const V10: string[] = [
  `CREATE TABLE IF NOT EXISTS client_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('error', 'check', 'note')),
    code TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    route TEXT NOT NULL DEFAULT '',
    browser TEXT NOT NULL DEFAULT '',
    user_agent TEXT NOT NULL DEFAULT '',
    auth_uid TEXT,
    email TEXT,
    details TEXT NOT NULL DEFAULT '{}',
    ip_hash TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE INDEX IF NOT EXISTS client_reports_at ON client_reports(created_at)`,
  `CREATE INDEX IF NOT EXISTS client_reports_ip ON client_reports(ip_hash, created_at)`,
];

// v11: staff may change or remove someone's bid in an open auction (a mistake, at their request). Every such change
// is kept: who, when, from what to what, and why. new_amount NULL = the bid was removed.
const V11: string[] = [
  `CREATE TABLE IF NOT EXISTS bid_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id TEXT NOT NULL REFERENCES auctions(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    old_amount INTEGER NOT NULL,
    old_source TEXT NOT NULL,
    new_amount INTEGER,
    reason TEXT NOT NULL,
    created_by INTEGER NOT NULL REFERENCES users(id),
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS bid_changes_auction ON bid_changes(auction_id)`,
  `CREATE INDEX IF NOT EXISTS bid_changes_user ON bid_changes(user_id)`,
];

// v12: every change to a bid, in order: placed, lowered, changed by staff, removed. The bids table keeps only each
// person's latest bid, so this is what lets the price be drawn over the auction's time. amount NULL = removed.
// Before this, only the latest bid of each person was kept: those are copied in, marked partial.
const V12: string[] = [
  `CREATE TABLE IF NOT EXISTS bid_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    auction_id TEXT NOT NULL REFERENCES auctions(id),
    user_id INTEGER NOT NULL REFERENCES users(id),
    amount INTEGER,
    source TEXT NOT NULL CHECK (source IN ('manual','auto','staff','removed')),
    created_at TEXT NOT NULL,
    partial INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS bid_events_auction ON bid_events(auction_id, created_at)`,
  `INSERT INTO bid_events (auction_id, user_id, amount, source, created_at, partial)
   SELECT auction_id, user_id, amount, source, updated_at, 1 FROM bids ORDER BY updated_at`,
];

// v13: staff can mark someone in a pool as unable to win that auction (a personal constraint, a deadline at work). They
// stay in the pool and pay their share, but they cannot bid, are never drawn or forced, and cannot take the duty over.
// no_win_note is for staff only; no_win_by and no_win_at say who marked them, and when.
const V13: string[] = [
  `ALTER TABLE auction_pool ADD COLUMN no_win INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE auction_pool ADD COLUMN no_win_note TEXT`,
  `ALTER TABLE auction_pool ADD COLUMN no_win_by INTEGER REFERENCES users(id)`,
  `ALTER TABLE auction_pool ADD COLUMN no_win_at TEXT`,
];

// Pool lists each duty manager keeps for themselves (say, "Saturday guard, career staff"), loaded into a new auction's
// pool in one click. Members are a JSON array of user ids; whoever is no longer active is skipped when a list is used.
const V14: string[] = [
  `CREATE TABLE IF NOT EXISTS pool_lists (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id INTEGER NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    duty_type_id INTEGER REFERENCES duty_types(id),
    user_ids TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (owner_id, name)
  )`,
];

// v15: an auction can have several winners (a duty that needs two people): `seats` is how many. Each place filled is a
// row in auction_seats: who won it, how (bid, draw, forced) and at what price, and who does it now (assignee_id, after
// a handover). Results now live there; the auction row's own winner, price and assignee are kept for old rows only, and
// are copied in as seat 1. A handover names the place it moves, and each place has at most one open offer. lock stamps
// a place while a handover batch moves it.
const V15: string[] = [
  `ALTER TABLE auctions ADD COLUMN seats INTEGER NOT NULL DEFAULT 1`,
  `CREATE TABLE IF NOT EXISTS auction_seats (
    auction_id TEXT NOT NULL REFERENCES auctions(id),
    seat INTEGER NOT NULL,
    method TEXT NOT NULL CHECK (method IN ('auction','forced','lottery')),
    winner_id INTEGER NOT NULL REFERENCES users(id),
    assignee_id INTEGER REFERENCES users(id),
    price_cents INTEGER NOT NULL,
    lock TEXT,
    PRIMARY KEY (auction_id, seat)
  )`,
  `CREATE INDEX IF NOT EXISTS auction_seats_holder ON auction_seats(COALESCE(assignee_id, winner_id))`,
  `INSERT OR IGNORE INTO auction_seats (auction_id, seat, method, winner_id, assignee_id, price_cents)
   SELECT id, 1, COALESCE(method, 'auction'), winner_id, assignee_id, COALESCE(price_cents, 0) FROM auctions WHERE winner_id IS NOT NULL`,
  `ALTER TABLE handovers ADD COLUMN seat INTEGER NOT NULL DEFAULT 1`,
  `DROP INDEX IF EXISTS handovers_one_open`,
  `CREATE UNIQUE INDEX IF NOT EXISTS handovers_one_open ON handovers(auction_id, seat) WHERE status = 'open'`,
];

// v16: someone bankrupt in the pool of an auction with places left takes a place when it is published, and the auction
// is for the rest: forced is their order (1 first; 0 = no place yet). They do not bid, and at closing they are paid
// like every other performer.
const V16: string[] = [`ALTER TABLE auction_pool ADD COLUMN forced INTEGER NOT NULL DEFAULT 0`];

// v17: every auction belongs to a branch, and that branch's duty officer manages it; NULL = the whole organization,
// which only admins manage. An existing auction whose pool is all from one branch belongs to that branch; any other
// (people from several branches, or without one) to the whole organization.
const V17: string[] = [
  `ALTER TABLE auctions ADD COLUMN branch TEXT`,
  `UPDATE auctions SET branch = (SELECT MIN(u.branch) FROM auction_pool p JOIN users u ON u.id = p.user_id WHERE p.auction_id = auctions.id)
   WHERE (SELECT COUNT(DISTINCT COALESCE(u.branch, '')) FROM auction_pool p JOIN users u ON u.id = p.user_id WHERE p.auction_id = auctions.id) = 1`,
  `CREATE INDEX IF NOT EXISTS auctions_branch ON auctions(branch)`,
];

export const MIGRATIONS: string[][] = [V1, V2, V3, V4, V5, V6, V7, V8, V9, V10, V11, V12, V13, V14, V15, V16, V17];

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
