//! SQLite persistence — per-environment credentials, access tokens, settings.
//!
//! Secret fields (consumer secret, access token, access secret) are encrypted
//! before being written and decrypted on read. The key is 32 random bytes
//! stored as hex in the OS keychain (Windows Credential Manager / macOS
//! Keychain / Linux Secret Service) via the `keyring` crate — the user never
//! sees or types it. Non-secret fields (consumer key, env, timestamps) are
//! cleartext so the DB stays inspectable.
//!
//! Pattern mirrors go-logviewer's storage.rs (XOR + base64). Not AES, but
//! sufficient for at-rest protection on a personal machine: an attacker needs
//! both the DB file and keychain access to recover secrets.

use crate::models::{Environment, Side, Transaction, Watchlist, WatchlistEntry};
use anyhow::{Context, Result};
use base64::Engine;
use rusqlite::{params, Connection, OptionalExtension};

const KEYRING_SERVICE: &str = "doughjo";
/// The app was called "ETrade Transaction Viewer" (etrade-viewer) before it
/// became Doughjo: its key and data folder are picked up once, on first run.
const OLD_KEYRING_SERVICE: &str = "etrade-viewer";
const APP_DIR: &str = "Doughjo";
const OLD_APP_DIR: &str = "etrade-viewer";

/// `{data_dir}/Doughjo` (DB, crash.log, fallback key file). Moves the old
/// `etrade-viewer` folder there the first time, so the cache and token survive
/// the rename.
pub fn app_data_dir() -> std::path::PathBuf {
    let base = dirs::data_dir().unwrap_or_else(std::env::temp_dir);
    let dir = base.join(APP_DIR);
    let old = base.join(OLD_APP_DIR);
    if !dir.exists() && old.is_dir() && std::fs::rename(&old, &dir).is_err() {
        // Couldn't move it (a file in use?): keep using it where it is rather
        // than starting over with an empty cache. Moved on a later launch.
        return old;
    }
    dir
}

/// The encryption key under the pre-rename keychain service, if there is one.
fn old_keychain_key() -> Option<String> {
    let old = keyring::Entry::new(OLD_KEYRING_SERVICE, KEYRING_USER).ok()?;
    old.get_password().ok().filter(|h| h.len() == 64)
}
const KEYRING_USER: &str = "token-encryption-key";

pub struct Storage {
    conn: Connection,
    key: Vec<u8>,
}

/// Stored consumer credentials for one environment.
pub struct StoredCredentials {
    pub consumer_key: String,
    pub consumer_secret: String,
}

/// Stored access token for one environment.
pub struct StoredToken {
    pub access_token: String,
    pub access_secret: String,
    pub obtained_at: i64,
}

// ── Duplicate-execution detection ─────────────────────────────────────────────
//
// E*TRADE reports a just-executed trade under a PROVISIONAL transactionId, then
// re-reports the same execution later under a different, permanent id once it
// settles and fees are booked. Observed shape (all 9 duplicated trades in the
// local cache agreed):
//
//   26208500536905  17:15:43  Sold -36 ASML @1630.14  amount 58683.82  fee 1.21
//   26208201038794  17:17:47  Sold -36 ASML @1630.14  amount 58683.82  fee 0.00
//
// Same symbol, type, quantity, price and amount; timestamps ~2 minutes apart;
// the settled copy carries the fee and the earlier (true execution) timestamp.
// Because the cache is keyed on transactionId, the settled copy inserts as a new
// row instead of replacing the provisional one — so any trade fetched on
// execution day and re-fetched after settlement ends up stored twice, which is
// what produces phantom duplicate chart panels and double-counted P&L.
//
// Two rows are treated as one execution only when every economic field matches
// exactly and they are minutes apart. Requiring quantity AND price AND amount to
// all agree keeps genuine repeat orders (whose fills differ by at least a cent)
// distinct. Restricted to real trades — zero-quantity bookkeeping rows
// (contributions, dividends) can legitimately repeat with identical values.

/// Time window within which two identical trade records are the same execution.
const DUP_WINDOW_MS: i64 = 10 * 60 * 1000;

/// True if this row is a trade whose economics are comparable at all.
fn is_trade(t: &Transaction) -> bool {
    matches!(t.side, Side::Buy | Side::Sell) && t.quantity.abs() > 1e-9 && t.price.abs() > 1e-9
}

/// True if `a` and `b` are the same execution reported twice by E*TRADE.
fn same_execution(a: &Transaction, b: &Transaction) -> bool {
    a.transaction_id != b.transaction_id
        && is_trade(a)
        && is_trade(b)
        && a.symbol == b.symbol
        && a.transaction_type == b.transaction_type
        && a.side == b.side
        && (a.quantity - b.quantity).abs() < 1e-4
        && (a.price - b.price).abs() < 1e-6
        && (a.amount - b.amount).abs() < 0.005
        && (a.date_ms - b.date_ms).abs() <= DUP_WINDOW_MS
}

/// True if `incoming` is the better copy of an execution already represented by
/// `existing` — i.e. the settled record. That is the copy with fees booked, and
/// failing that the earlier timestamp (the provisional copy is stamped when
/// E*TRADE created the record, a couple of minutes after the fill).
fn settled_wins(existing: &Transaction, incoming: &Transaction) -> bool {
    let (fe, fi) = (existing.fee.abs(), incoming.fee.abs());
    if (fe - fi).abs() > 1e-9 {
        fi > fe
    } else {
        incoming.date_ms < existing.date_ms
    }
}

/// Collapse provisional/settled duplicates in a result set, preserving order.
/// Applied on read so a cache that already accumulated duplicates reports
/// correctly without rewriting the user's stored rows.
pub fn dedupe_executions(rows: Vec<Transaction>) -> Vec<Transaction> {
    let mut out: Vec<Transaction> = Vec::with_capacity(rows.len());
    for t in rows {
        match out.iter().position(|k| same_execution(k, &t)) {
            // Keep whichever copy is the settled one, in the slot already held.
            Some(i) => {
                if settled_wins(&out[i], &t) {
                    out[i] = t;
                }
            }
            None => out.push(t),
        }
    }
    out
}

#[cfg(test)]
mod dedupe_tests {
    use super::*;

    fn txn(id: &str, date_ms: i64, side: Side, qty: f64, price: f64, amt: f64, fee: f64) -> Transaction {
        Transaction {
            transaction_id: id.into(),
            date_ms,
            transaction_type: if side == Side::Buy { "Bought".into() } else { "Sold".into() },
            description: "ASML HOLDING NV NY REG NEW UNSOLICITED TRADE".into(),
            symbol: "ASML".into(),
            security_type: "EQ".into(),
            side,
            quantity: qty,
            price,
            amount: amt,
            fee,
        }
    }

    /// The real pair observed in the cache: settled copy (fee booked, earlier
    /// timestamp) must survive, provisional copy must be dropped.
    #[test]
    fn collapses_provisional_and_settled_copies() {
        let settled = txn("26208500536905", 1785172543000, Side::Sell, -36.0, 1630.14, 58683.82, 1.21);
        let provisional = txn("26208201038794", 1785172667000, Side::Sell, -36.0, 1630.14, 58683.82, 0.0);
        for rows in [
            vec![settled.clone(), provisional.clone()],
            vec![provisional.clone(), settled.clone()],
        ] {
            let out = dedupe_executions(rows);
            assert_eq!(out.len(), 1);
            assert_eq!(out[0].transaction_id, "26208500536905");
            assert_eq!(out[0].fee, 1.21);
        }
    }

    /// Both copies fee-free (the observed MU/SPDW/NVDA-buy pairs): the earlier
    /// timestamp wins.
    #[test]
    fn collapses_fee_free_pair_by_timestamp() {
        let out = dedupe_executions(vec![
            txn("26176200629875", 1782397837000, Side::Buy, 25.0, 1153.59, -28839.75, 0.0),
            txn("26176500906171", 1782397713000, Side::Buy, 25.0, 1153.59, -28839.75, 0.0),
        ]);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].transaction_id, "26176500906171");
    }

    #[test]
    fn keeps_genuinely_distinct_trades() {
        // Same symbol and quantity minutes apart, but the fills differ — two orders.
        let a = txn("1", 1785172543000, Side::Sell, -36.0, 1630.14, 58683.82, 1.21);
        let b = txn("2", 1785172667000, Side::Sell, -36.0, 1630.20, 58685.98, 1.21);
        assert_eq!(dedupe_executions(vec![a.clone(), b]).len(), 2);
        // Identical economics but well outside the window — a repeat order later on.
        let c = txn("3", 1785172543000 + DUP_WINDOW_MS + 1, Side::Sell, -36.0, 1630.14, 58683.82, 1.21);
        assert_eq!(dedupe_executions(vec![a, c]).len(), 2);
    }

    /// Zero-quantity bookkeeping rows (the duplicate-looking Contribution and
    /// Dividend pairs) must never be collapsed.
    #[test]
    fn keeps_zero_quantity_bookkeeping_rows() {
        let mut a = txn("25290600004483", 1761724800000, Side::Other, 0.0, 0.0, 0.0, 0.0);
        a.transaction_type = "Contribution".into();
        a.symbol = String::new();
        let mut b = a.clone();
        b.transaction_id = "25290600004484".into();
        assert_eq!(dedupe_executions(vec![a, b]).len(), 2);
    }
}

// ── Key management ────────────────────────────────────────────────────────────

fn get_or_create_key() -> Result<Vec<u8>> {
    // Prefer the OS keychain.
    if let Ok(entry) = keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER) {
        match entry.get_password() {
            Ok(hex) if hex.len() == 64 => return Ok(hex_to_bytes(&hex)),
            Ok(_) => {} // malformed — fall through to (re)create
            Err(keyring::Error::NoEntry) => {
                // Renamed app: carry the old key over, or tokens won't decrypt.
                if let Some(hex) = old_keychain_key() {
                    if entry.set_password(&hex).is_ok() {
                        return Ok(hex_to_bytes(&hex));
                    }
                }
                let bytes = random_bytes(32);
                if entry.set_password(&bytes_to_hex(&bytes)).is_ok() {
                    return Ok(bytes);
                }
                // keychain write failed — fall back to a stable file key.
            }
            Err(_) => {} // keychain unavailable — fall back to file
        }
    }
    key_from_file()
}

/// File-based fallback key at `{data_dir}/Doughjo/.keyfile` (hex). Ensures
/// the encryption key stays stable across restarts even when the OS keychain is
/// unavailable, so encrypted secrets/tokens always decrypt. Without this, a lost
/// key silently corrupts every stored secret on the next launch.
fn key_from_file() -> Result<Vec<u8>> {
    let dir = app_data_dir();
    std::fs::create_dir_all(&dir)?;
    let path = dir.join(".keyfile");
    if let Ok(hex) = std::fs::read_to_string(&path) {
        let hex = hex.trim();
        if hex.len() == 64 {
            return Ok(hex_to_bytes(hex));
        }
    }
    let bytes = random_bytes(32);
    std::fs::write(&path, bytes_to_hex(&bytes)).context("failed to write key file")?;
    Ok(bytes)
}

fn random_bytes(n: usize) -> Vec<u8> {
    use rand::RngCore;
    let mut buf = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut buf);
    buf
}

fn bytes_to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

fn hex_to_bytes(hex: &str) -> Vec<u8> {
    (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap_or(0))
        .collect()
}

fn encrypt(plaintext: &str, key: &[u8]) -> String {
    if plaintext.is_empty() {
        return String::new();
    }
    let enc: Vec<u8> = plaintext
        .as_bytes()
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ key[i % key.len()])
        .collect();
    base64::engine::general_purpose::STANDARD.encode(enc)
}

fn decrypt(ciphertext: &str, key: &[u8]) -> String {
    if ciphertext.is_empty() {
        return String::new();
    }
    match base64::engine::general_purpose::STANDARD.decode(ciphertext) {
        Ok(bytes) => {
            let dec: Vec<u8> = bytes
                .iter()
                .enumerate()
                .map(|(i, b)| b ^ key[i % key.len()])
                .collect();
            String::from_utf8(dec).unwrap_or_default()
        }
        Err(_) => ciphertext.to_string(),
    }
}

// ── Storage impl ──────────────────────────────────────────────────────────────

impl Storage {
    pub fn open() -> Result<Self> {
        let dir = app_data_dir();
        std::fs::create_dir_all(&dir)?;
        let conn = Connection::open(dir.join("viewer.db"))?;
        let key = get_or_create_key()?;

        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS credentials (
                env TEXT PRIMARY KEY,
                consumer_key TEXT NOT NULL,
                consumer_secret TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS tokens (
                env TEXT PRIMARY KEY,
                access_token TEXT NOT NULL,
                access_secret TEXT NOT NULL,
                obtained_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            -- Local transaction cache. Accumulates history beyond E*TRADE's
            -- rolling ~2-year API window: every fetch upserts here and the UI
            -- reads from this table, so older rows survive after the API drops
            -- them. Keyed by (env, account, transactionId) — re-fetching the
            -- same transaction updates in place rather than duplicating.
            CREATE TABLE IF NOT EXISTS transactions (
                env TEXT NOT NULL,
                account_id_key TEXT NOT NULL,
                transaction_id TEXT NOT NULL,
                date_ms INTEGER NOT NULL,
                transaction_type TEXT NOT NULL,
                description TEXT NOT NULL,
                symbol TEXT NOT NULL,
                security_type TEXT NOT NULL,
                side TEXT NOT NULL,
                quantity REAL NOT NULL,
                price REAL NOT NULL,
                amount REAL NOT NULL,
                fee REAL NOT NULL,
                cached_at INTEGER NOT NULL,
                PRIMARY KEY (env, account_id_key, transaction_id)
            );
            CREATE INDEX IF NOT EXISTS idx_txn_account_date
                ON transactions(env, account_id_key, date_ms DESC);
            -- Watchlists. Purely local: E*TRADE's API exposes no watchlist
            -- resource (only Accounts, Market, Order and Alerts), so the lists
            -- live here and are priced with the ordinary quote endpoint. Not
            -- env- or account-scoped — a list of symbols you're following isn't
            -- a property of either.
            CREATE TABLE IF NOT EXISTS watchlists (
                name TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS watchlist_symbols (
                list_name TEXT NOT NULL,
                symbol TEXT NOT NULL,
                added_ms INTEGER NOT NULL,
                PRIMARY KEY (list_name, symbol)
            );
            "#,
        )?;
        Ok(Self { conn, key })
    }

    // ── Transaction cache ──────────────────────────────────────────────────

    /// Find a stored row that is the same execution as `t` under a different
    /// transactionId (E*TRADE's provisional-then-settled reporting). Narrows with
    /// SQL, then confirms with the shared `same_execution` rule.
    fn find_execution_twin(
        &self,
        env: Environment,
        account_id_key: &str,
        t: &Transaction,
    ) -> Result<Option<Transaction>> {
        if !is_trade(t) {
            return Ok(None);
        }
        let mut stmt = self.conn.prepare(
            "SELECT transaction_id, date_ms, transaction_type, description, symbol,
                    security_type, side, quantity, price, amount, fee
             FROM transactions
             WHERE env=?1 AND account_id_key=?2 AND symbol=?3 AND transaction_type=?4
               AND transaction_id<>?5 AND ABS(date_ms - ?6) <= ?7",
        )?;
        let rows = stmt.query_map(
            params![
                env.as_str(),
                account_id_key,
                t.symbol,
                t.transaction_type,
                t.transaction_id,
                t.date_ms,
                DUP_WINDOW_MS,
            ],
            |r| {
                let side: String = r.get(6)?;
                Ok(Transaction {
                    transaction_id: r.get(0)?,
                    date_ms: r.get(1)?,
                    transaction_type: r.get(2)?,
                    description: r.get(3)?,
                    symbol: r.get(4)?,
                    security_type: r.get(5)?,
                    side: Side::from_str(&side),
                    quantity: r.get(7)?,
                    price: r.get(8)?,
                    amount: r.get(9)?,
                    fee: r.get(10)?,
                })
            },
        )?;
        for row in rows {
            let row = row?;
            if same_execution(&row, t) {
                return Ok(Some(row));
            }
        }
        Ok(None)
    }

    /// Insert or update a batch of transactions for one account. Existing rows
    /// (same transaction_id) are refreshed in place; a trade E*TRADE re-reported
    /// under a new id after settlement replaces its provisional copy rather than
    /// adding a second row.
    pub fn upsert_transactions(
        &self,
        env: Environment,
        account_id_key: &str,
        txns: &[Transaction],
    ) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        let sql = "INSERT INTO transactions
            (env, account_id_key, transaction_id, date_ms, transaction_type, description,
             symbol, security_type, side, quantity, price, amount, fee, cached_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
            ON CONFLICT(env, account_id_key, transaction_id) DO UPDATE SET
                date_ms=excluded.date_ms, transaction_type=excluded.transaction_type,
                description=excluded.description, symbol=excluded.symbol,
                security_type=excluded.security_type, side=excluded.side,
                quantity=excluded.quantity, price=excluded.price,
                amount=excluded.amount, fee=excluded.fee, cached_at=excluded.cached_at";
        let mut stmt = self.conn.prepare(sql)?;
        for t in txns {
            // Skip rows with no usable id (can't dedupe them reliably).
            if t.transaction_id.is_empty() {
                continue;
            }
            // A settled trade arrives under a NEW transactionId, so the primary key
            // won't catch it. Find any stored copy of the same execution and either
            // replace it or drop this row, so the cache holds one row per trade.
            if let Some(twin) = self.find_execution_twin(env, account_id_key, t)? {
                if settled_wins(&twin, t) {
                    self.delete_transaction(env, account_id_key, &twin.transaction_id)?;
                } else {
                    continue;
                }
            }
            stmt.execute(params![
                env.as_str(),
                account_id_key,
                t.transaction_id,
                t.date_ms,
                t.transaction_type,
                t.description,
                t.symbol,
                t.security_type,
                t.side.as_str(),
                t.quantity,
                t.price,
                t.amount,
                t.fee,
                now,
            ])?;
        }
        Ok(())
    }

    /// Import transactions from a CSV (or any external source) into the cache.
    /// Deduplicates by CONTENT — date, symbol, quantity, amount — so a row that
    /// already exists from the live API (which uses different numeric ids) or a
    /// prior import is skipped rather than duplicated. Rows with no parseable
    /// date arrive as date_ms = 0 and are imported as-is. Returns the number of
    /// genuinely new rows inserted.
    pub fn import_transactions(
        &self,
        env: Environment,
        account_id_key: &str,
        txns: &[Transaction],
    ) -> Result<usize> {
        let now = chrono::Utc::now().timestamp();
        let mut check = self.conn.prepare(
            "SELECT COUNT(*) FROM transactions
             WHERE env=?1 AND account_id_key=?2 AND date_ms=?3 AND symbol=?4
               AND ABS(quantity - ?5) < 0.0001 AND ABS(amount - ?6) < 0.01",
        )?;
        let mut insert = self.conn.prepare(
            "INSERT INTO transactions
             (env, account_id_key, transaction_id, date_ms, transaction_type, description,
              symbol, security_type, side, quantity, price, amount, fee, cached_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
             ON CONFLICT(env, account_id_key, transaction_id) DO NOTHING",
        )?;
        let mut inserted = 0usize;
        for t in txns {
            let dup: i64 = check.query_row(
                params![env.as_str(), account_id_key, t.date_ms, t.symbol, t.quantity, t.amount],
                |r| r.get(0),
            )?;
            if dup > 0 {
                continue;
            }
            // Synthesize a stable id from content so re-importing the same file
            // doesn't create duplicates.
            let id = if t.transaction_id.is_empty() {
                format!(
                    "imp:{}:{}:{}:{}:{}:{}",
                    t.date_ms, t.symbol, t.transaction_type, t.quantity, t.price, t.amount
                )
            } else {
                t.transaction_id.clone()
            };
            insert.execute(params![
                env.as_str(),
                account_id_key,
                id,
                t.date_ms,
                t.transaction_type,
                t.description,
                t.symbol,
                t.security_type,
                t.side.as_str(),
                t.quantity,
                t.price,
                t.amount,
                t.fee,
                now,
            ])?;
            inserted += 1;
        }
        Ok(inserted)
    }

    /// Delete a single cached transaction by id (used to remove a manual entry).
    pub fn delete_transaction(
        &self,
        env: Environment,
        account_id_key: &str,
        transaction_id: &str,
    ) -> Result<()> {
        self.conn.execute(
            "DELETE FROM transactions WHERE env=?1 AND account_id_key=?2 AND transaction_id=?3",
            params![env.as_str(), account_id_key, transaction_id],
        )?;
        Ok(())
    }

    /// Replace a manual entry: remove the old row, then insert the edited one
    /// with a fresh content-derived id. Only intended for manual/imported rows.
    pub fn update_transaction(
        &self,
        env: Environment,
        account_id_key: &str,
        old_id: &str,
        t: &Transaction,
    ) -> Result<()> {
        self.delete_transaction(env, account_id_key, old_id)?;
        let now = chrono::Utc::now().timestamp();
        let id = format!(
            "imp:{}:{}:{}:{}:{}:{}",
            t.date_ms, t.symbol, t.transaction_type, t.quantity, t.price, t.amount
        );
        self.conn.execute(
            "INSERT INTO transactions
             (env, account_id_key, transaction_id, date_ms, transaction_type, description,
              symbol, security_type, side, quantity, price, amount, fee, cached_at)
             VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)
             ON CONFLICT(env, account_id_key, transaction_id) DO UPDATE SET
                date_ms=excluded.date_ms, transaction_type=excluded.transaction_type,
                description=excluded.description, symbol=excluded.symbol,
                security_type=excluded.security_type, side=excluded.side,
                quantity=excluded.quantity, price=excluded.price,
                amount=excluded.amount, fee=excluded.fee, cached_at=excluded.cached_at",
            params![
                env.as_str(), account_id_key, id, t.date_ms, t.transaction_type, t.description,
                t.symbol, t.security_type, t.side.as_str(), t.quantity, t.price, t.amount, t.fee, now,
            ],
        )?;
        Ok(())
    }

    /// Read cached transactions for an account within [start_ms, end_ms],
    /// newest first.
    pub fn query_transactions(
        &self,
        env: Environment,
        account_id_key: &str,
        start_ms: i64,
        end_ms: i64,
    ) -> Result<Vec<Transaction>> {
        let mut stmt = self.conn.prepare(
            "SELECT transaction_id, date_ms, transaction_type, description, symbol,
                    security_type, side, quantity, price, amount, fee
             FROM transactions
             WHERE env=?1 AND account_id_key=?2 AND date_ms BETWEEN ?3 AND ?4
             ORDER BY date_ms DESC",
        )?;
        let rows = stmt.query_map(
            params![env.as_str(), account_id_key, start_ms, end_ms],
            |r| {
                let side: String = r.get(6)?;
                Ok(Transaction {
                    transaction_id: r.get(0)?,
                    date_ms: r.get(1)?,
                    transaction_type: r.get(2)?,
                    description: r.get(3)?,
                    symbol: r.get(4)?,
                    security_type: r.get(5)?,
                    side: Side::from_str(&side),
                    quantity: r.get(7)?,
                    price: r.get(8)?,
                    amount: r.get(9)?,
                    fee: r.get(10)?,
                })
            },
        )?;
        // Collapse E*TRADE's provisional/settled duplicate pairs. Done on read so
        // a cache that already accumulated them reports correctly immediately.
        Ok(dedupe_executions(rows.collect::<Result<Vec<_>, _>>()?))
    }

    // ── Watchlists ─────────────────────────────────────────────────────────

    /// Every watchlist with its symbols, lists alphabetical and symbols in the
    /// order they were added.
    pub fn list_watchlists(&self) -> Result<Vec<Watchlist>> {
        let mut names = self.conn.prepare("SELECT name FROM watchlists ORDER BY name")?;
        let names: Vec<String> = names
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut syms = self.conn.prepare(
            "SELECT symbol, added_ms FROM watchlist_symbols
             WHERE list_name=?1 ORDER BY added_ms, symbol",
        )?;
        let mut out = Vec::with_capacity(names.len());
        for name in names {
            let symbols = syms
                .query_map(params![name], |r| {
                    Ok(WatchlistEntry { symbol: r.get(0)?, added_ms: r.get(1)? })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            out.push(Watchlist { name, symbols });
        }
        Ok(out)
    }

    /// Create a list if it doesn't exist. Names are trimmed; blank is rejected.
    pub fn create_watchlist(&self, name: &str) -> Result<()> {
        let name = name.trim();
        if name.is_empty() {
            anyhow::bail!("watchlist name cannot be empty");
        }
        self.conn.execute(
            "INSERT INTO watchlists (name, created_at) VALUES (?1, ?2)
             ON CONFLICT(name) DO NOTHING",
            params![name, chrono::Utc::now().timestamp()],
        )?;
        Ok(())
    }

    /// Delete a list and everything on it.
    pub fn delete_watchlist(&self, name: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM watchlist_symbols WHERE list_name=?1", params![name])?;
        self.conn
            .execute("DELETE FROM watchlists WHERE name=?1", params![name])?;
        Ok(())
    }

    /// Add a symbol to a list, creating the list if needed. Symbols are stored
    /// upper-cased and trimmed so they match quote lookups and portfolio rows.
    pub fn add_watchlist_symbol(&self, name: &str, symbol: &str) -> Result<()> {
        let symbol = symbol.trim().to_uppercase();
        if symbol.is_empty() {
            anyhow::bail!("symbol cannot be empty");
        }
        self.create_watchlist(name)?;
        self.conn.execute(
            "INSERT INTO watchlist_symbols (list_name, symbol, added_ms) VALUES (?1, ?2, ?3)
             ON CONFLICT(list_name, symbol) DO NOTHING",
            params![name.trim(), symbol, chrono::Utc::now().timestamp_millis()],
        )?;
        Ok(())
    }

    pub fn remove_watchlist_symbol(&self, name: &str, symbol: &str) -> Result<()> {
        self.conn.execute(
            "DELETE FROM watchlist_symbols WHERE list_name=?1 AND symbol=?2",
            params![name, symbol.trim().to_uppercase()],
        )?;
        Ok(())
    }

    /// (count, earliest date_ms, latest date_ms) of cached rows for an account.
    pub fn cache_stats(
        &self,
        env: Environment,
        account_id_key: &str,
    ) -> Result<(usize, Option<i64>, Option<i64>)> {
        self.conn
            .query_row(
                "SELECT COUNT(*), MIN(date_ms), MAX(date_ms) FROM transactions
                 WHERE env=?1 AND account_id_key=?2",
                params![env.as_str(), account_id_key],
                |r| {
                    let count: i64 = r.get(0)?;
                    let min: Option<i64> = r.get(1)?;
                    let max: Option<i64> = r.get(2)?;
                    Ok((count as usize, min, max))
                },
            )
            .map_err(Into::into)
    }

    // ── Settings ───────────────────────────────────────────────────────────

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row("SELECT value FROM settings WHERE key=?1", params![key], |r| {
                r.get(0)
            })
            .optional()?)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO settings (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// Active environment (defaults to production).
    pub fn active_environment(&self) -> Environment {
        self.get_setting("active_env")
            .ok()
            .flatten()
            .map(|s| Environment::from_str(&s))
            .unwrap_or(Environment::Production)
    }

    pub fn set_active_environment(&self, env: Environment) -> Result<()> {
        self.set_setting("active_env", env.as_str())
    }

    // ── Credentials ──────────────────────────────────────────────────────────

    pub fn save_credentials(&self, env: Environment, consumer_key: &str, consumer_secret: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO credentials (env, consumer_key, consumer_secret) VALUES (?1, ?2, ?3)
             ON CONFLICT(env) DO UPDATE SET consumer_key = excluded.consumer_key, consumer_secret = excluded.consumer_secret",
            params![env.as_str(), consumer_key, encrypt(consumer_secret, &self.key)],
        )?;
        Ok(())
    }

    pub fn get_credentials(&self, env: Environment) -> Result<Option<StoredCredentials>> {
        let row = self
            .conn
            .query_row(
                "SELECT consumer_key, consumer_secret FROM credentials WHERE env=?1",
                params![env.as_str()],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            )
            .optional()?;
        Ok(row.map(|(ck, cs)| StoredCredentials {
            consumer_key: ck,
            consumer_secret: decrypt(&cs, &self.key),
        }))
    }

    /// Drop the legacy locally-stored consumer credentials (after they've been
    /// moved to Keylo).
    pub fn delete_credentials(&self, env: Environment) -> Result<()> {
        self.conn
            .execute("DELETE FROM credentials WHERE env=?1", params![env.as_str()])?;
        Ok(())
    }

    // ── Tokens ───────────────────────────────────────────────────────────────

    pub fn save_token(&self, env: Environment, access_token: &str, access_secret: &str) -> Result<()> {
        let now = chrono::Utc::now().timestamp();
        self.conn.execute(
            "INSERT INTO tokens (env, access_token, access_secret, obtained_at) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT(env) DO UPDATE SET access_token = excluded.access_token, access_secret = excluded.access_secret, obtained_at = excluded.obtained_at",
            params![env.as_str(), encrypt(access_token, &self.key), encrypt(access_secret, &self.key), now],
        )?;
        Ok(())
    }

    pub fn get_token(&self, env: Environment) -> Result<Option<StoredToken>> {
        let row = self
            .conn
            .query_row(
                "SELECT access_token, access_secret, obtained_at FROM tokens WHERE env=?1",
                params![env.as_str()],
                |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)),
            )
            .optional()?;
        Ok(row.map(|(at, as_, ts)| StoredToken {
            access_token: decrypt(&at, &self.key),
            access_secret: decrypt(&as_, &self.key),
            obtained_at: ts,
        }))
    }

    pub fn delete_token(&self, env: Environment) -> Result<()> {
        self.conn
            .execute("DELETE FROM tokens WHERE env=?1", params![env.as_str()])?;
        Ok(())
    }
}
