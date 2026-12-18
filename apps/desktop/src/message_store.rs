//! Per-profile native SQLite + trigram FTS5 message and index store (`messages/<space>/messages.sqlite`),
//! matching `packages/cli/src/runtime/messageStoreSqlite.ts` and `messageStoreSeal.ts`:
//! - `(link_id, sort_ts, id)` composite index serves `getMessagePage` and `getMessagePageAfter` in O(log N + limit);
//! - partial secondary indexes serve `findByFileId`, `findByPaymentId`, `findByWireId`, `findByReplyTo`,
//!   `getCardMessages`, `getFileMessages`, and `getFramedMessages` without scanning chat history;
//! - `chat_summaries` maintains per-chat/group counts and newest timestamps in step with writes;
//! - `escrow_block_rows` lists the rows `carries_escrow_block` accepts, for `getEscrowBlockMessages`: derived data
//!   only. Triggers on `messages` queue every inserted or rewritten row in `escrow_block_pending` (and drop deleted ones
//!   from both), whichever build or code path wrote it, and a read first sorts the queued rows into the index. A missing
//!   table or trigger, or a `meta` stamp other than `ESCROW_BLOCK_INDEX_VERSION`, empties the index and queues every row
//!   again; builds that predate it open the store unchanged and their writes are queued by the same triggers;
//! - `messages_fts` (`trigram` FTS5 over `(scope_tok, body)`, `contentless_delete = 1`) bounds both rare (`<= 256`
//!   probe hits) and common (`> 256` hits -> newest-first index stream) substring searches of 3+ characters on
//!   unsealed profiles; `< 3`-character queries use bounded index scans;
//! - sealed mode (`sealed: true`) keeps `messages_fts` strictly empty, encrypts row payloads and summary labels with
//!   AES-256-GCM under an HKDF-SHA256 derived key, and blinds string lookup columns with per-domain HMAC-SHA256 tags.

use crate::file_store::check_space;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use icu_normalizer::DecomposingNormalizerBorrowed;
use icu_properties::props::GeneralCategory;
use icu_properties::CodePointMapData;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::hkdf::{self, KeyType};
use ring::hmac;
use ring::rand::{SecureRandom, SystemRandom};
use rusqlite::types::Value as SqlValue;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

const SCHEMA_VERSION: i64 = 3;
const READ_MANY: usize = 256;
const FTS_SELECTIVE_CAP: usize = 256;
const FTS_PROBE_LIMIT: usize = FTS_SELECTIVE_CAP + 1;
const DEFAULT_SUMMARY_SCAN: usize = 256;
const CARD_KINDS: [&str; 3] = ["task", "routine", "usage"];
/// `ESCROW_BLOCK_INDEX_VERSION` of `packages/browser/src/shared/plsEscrowFilter.ts`, bumped with `carries_escrow_block`.
const ESCROW_BLOCK_INDEX_VERSION: i64 = 1;
const META_ESCROW_BLOCK_INDEX: &str = "escrow_block_index";
// A trigger's own `OR IGNORE` gives way to the firing statement's conflict clause, so the queue insert skips a queued
// row with `WHERE NOT EXISTS` instead (as the CLI store does).
const ESCROW_BLOCK_SCHEMA: [(&str, &str); 6] = [
    (
        "escrow_block_rows",
        "CREATE TABLE IF NOT EXISTS escrow_block_rows (rowid INTEGER PRIMARY KEY, link_id TEXT NOT NULL)",
    ),
    (
        "idx_escrow_block_rows_link",
        "CREATE INDEX IF NOT EXISTS idx_escrow_block_rows_link ON escrow_block_rows (link_id)",
    ),
    (
        "escrow_block_pending",
        "CREATE TABLE IF NOT EXISTS escrow_block_pending (rowid INTEGER PRIMARY KEY)",
    ),
    (
        "escrow_block_inserted",
        "CREATE TRIGGER IF NOT EXISTS escrow_block_inserted AFTER INSERT ON messages BEGIN INSERT INTO escrow_block_pending (rowid) SELECT new.rowid WHERE NOT EXISTS (SELECT 1 FROM escrow_block_pending WHERE rowid = new.rowid); END",
    ),
    (
        "escrow_block_rewritten",
        "CREATE TRIGGER IF NOT EXISTS escrow_block_rewritten AFTER UPDATE OF link_id, payload ON messages BEGIN INSERT INTO escrow_block_pending (rowid) SELECT new.rowid WHERE NOT EXISTS (SELECT 1 FROM escrow_block_pending WHERE rowid = new.rowid); END",
    ),
    (
        "escrow_block_deleted",
        "CREATE TRIGGER IF NOT EXISTS escrow_block_deleted AFTER DELETE ON messages BEGIN DELETE FROM escrow_block_rows WHERE rowid = old.rowid; DELETE FROM escrow_block_pending WHERE rowid = old.rowid; END",
    ),
];

/// Bounds on IPC inputs so a malformed or runaway request cannot exhaust memory or statement parameters.
pub const MAX_ROW_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_BATCH_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_BATCH_ROWS: usize = 2_000;
pub const MAX_ID_PART: usize = 512;
pub const MAX_IDS_LOOKUP: usize = 4_096;
pub const MAX_PAGE_LIMIT: usize = 10_000;
pub const MAX_QUERY_BYTES: usize = 4_096;

const SEAL_VERSION: u8 = 1;
const IV_BYTES: usize = 12;
const TAG_BYTES: usize = 16;
pub const SEAL_KEY_BYTES: usize = 32;
pub const LOCKED_ERROR: &str = "This profile is locked. Enter its passphrase first.";
const KEY_CHECK_NAME: &str = "key_check";
const KEY_CHECK_AAD: &str = "ghostly-msg-sqlite/key-check/v1";
const KEY_CHECK_VALUE: &[u8] = b"ghostly-ok";

struct KeyBytes32;
impl KeyType for KeyBytes32 {
    fn len(&self) -> usize {
        SEAL_KEY_BYTES
    }
}

fn derive_subkeys(
    master_key: &[u8],
) -> Result<([u8; SEAL_KEY_BYTES], [u8; SEAL_KEY_BYTES]), String> {
    if master_key.len() != SEAL_KEY_BYTES {
        return Err(format!(
            "Sealed SQLite message store requires a {SEAL_KEY_BYTES}-byte key"
        ));
    }
    let prk = hkdf::Salt::new(hkdf::HKDF_SHA256, &[]).extract(master_key);
    let mut enc = [0u8; SEAL_KEY_BYTES];
    prk.expand(&[b"ghostly-msg-sqlite/enc/v1"], KeyBytes32)
        .and_then(|okm| okm.fill(&mut enc))
        .map_err(|_| "Key derivation failed".to_string())?;
    let mut mac = [0u8; SEAL_KEY_BYTES];
    prk.expand(&[b"ghostly-msg-sqlite/mac/v1"], KeyBytes32)
        .and_then(|okm| okm.fill(&mut mac))
        .map_err(|_| "Key derivation failed".to_string())?;
    Ok((enc, mac))
}

pub fn seal_blob(
    enc_key: &[u8; SEAL_KEY_BYTES],
    aad: &str,
    plain: &[u8],
) -> Result<Vec<u8>, String> {
    let mut iv = [0u8; IV_BYTES];
    SystemRandom::new()
        .fill(&mut iv)
        .map_err(|_| "Random number generator unavailable".to_string())?;
    let unbound =
        UnboundKey::new(&AES_256_GCM, enc_key).map_err(|_| "Invalid cipher key".to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut ct = plain.to_vec();
    let tag = key
        .seal_in_place_separate_tag(
            Nonce::assume_unique_for_key(iv),
            Aad::from(aad.as_bytes()),
            &mut ct,
        )
        .map_err(|_| "Failed to seal message record".to_string())?;
    let mut out = Vec::with_capacity(1 + IV_BYTES + TAG_BYTES + ct.len());
    out.push(SEAL_VERSION);
    out.extend_from_slice(&iv);
    out.extend_from_slice(tag.as_ref());
    out.extend_from_slice(&ct);
    Ok(out)
}

pub fn open_blob(
    enc_key: &[u8; SEAL_KEY_BYTES],
    aad: &str,
    sealed: &[u8],
    failure_message: &str,
) -> Result<Vec<u8>, String> {
    if sealed.len() < 1 + IV_BYTES + TAG_BYTES || sealed[0] != SEAL_VERSION {
        return Err(failure_message.to_string());
    }
    let iv = &sealed[1..1 + IV_BYTES];
    let tag = &sealed[1 + IV_BYTES..1 + IV_BYTES + TAG_BYTES];
    let ct = &sealed[1 + IV_BYTES + TAG_BYTES..];
    let nonce = Nonce::try_assume_unique_for_key(iv).map_err(|_| failure_message.to_string())?;
    let unbound =
        UnboundKey::new(&AES_256_GCM, enc_key).map_err(|_| failure_message.to_string())?;
    let key = LessSafeKey::new(unbound);
    let mut buf = Vec::with_capacity(ct.len() + TAG_BYTES);
    buf.extend_from_slice(ct);
    buf.extend_from_slice(tag);
    let plain = key
        .open_in_place(nonce, Aad::from(aad.as_bytes()), &mut buf)
        .map_err(|_| failure_message.to_string())?;
    Ok(plain.to_vec())
}

struct MessageStoreSeal {
    sealed: bool,
    enc_key: Option<[u8; SEAL_KEY_BYTES]>,
    mac_key: Option<[u8; SEAL_KEY_BYTES]>,
}

impl Drop for MessageStoreSeal {
    fn drop(&mut self) {
        self.lock();
    }
}

impl MessageStoreSeal {
    fn new(sealed: bool) -> Self {
        Self {
            sealed,
            enc_key: None,
            mac_key: None,
        }
    }

    fn locked(&self) -> bool {
        self.sealed && (self.enc_key.is_none() || self.mac_key.is_none())
    }

    fn ensure_unlocked(&self) -> Result<(), String> {
        if self.locked() {
            Err(LOCKED_ERROR.into())
        } else {
            Ok(())
        }
    }

    fn lock(&mut self) {
        if let Some(mut enc) = self.enc_key.take() {
            enc.fill(0);
        }
        if let Some(mut mac) = self.mac_key.take() {
            mac.fill(0);
        }
    }

    fn unlock<R, W>(
        &mut self,
        master_key: &[u8],
        read_check: R,
        write_check: W,
    ) -> Result<(), String>
    where
        R: FnOnce() -> Result<Option<Vec<u8>>, String>,
        W: FnOnce(&[u8]) -> Result<(), String>,
    {
        if !self.sealed {
            return Ok(());
        }
        let (mut enc, mut mac) = derive_subkeys(master_key)?;
        match read_check()? {
            Some(check) => {
                let opened = open_blob(&enc, KEY_CHECK_AAD, &check, "Wrong profile key");
                match opened {
                    Ok(bytes) if bytes == KEY_CHECK_VALUE => {}
                    _ => {
                        enc.fill(0);
                        mac.fill(0);
                        return Err("Wrong profile key".into());
                    }
                }
            }
            None => {
                let sealed_check = match seal_blob(&enc, KEY_CHECK_AAD, KEY_CHECK_VALUE) {
                    Ok(b) => b,
                    Err(e) => {
                        enc.fill(0);
                        mac.fill(0);
                        return Err(e);
                    }
                };
                if let Err(e) = write_check(&sealed_check) {
                    enc.fill(0);
                    mac.fill(0);
                    return Err(e);
                }
            }
        }
        self.lock();
        self.enc_key = Some(enc);
        self.mac_key = Some(mac);
        Ok(())
    }

    fn tag(&self, domain: &str, value: &str) -> String {
        let key = hmac::Key::new(hmac::HMAC_SHA256, self.mac_key.as_ref().expect("unlocked"));
        let mut ctx = hmac::Context::with_key(&key);
        ctx.update(domain.as_bytes());
        ctx.update(&[0u8]);
        ctx.update(value.as_bytes());
        URL_SAFE_NO_PAD.encode(ctx.sign().as_ref())
    }

    fn link_col(&self, link_id: &str) -> String {
        if self.sealed {
            self.tag("link", link_id)
        } else {
            link_id.to_string()
        }
    }

    fn scope_col(&self, scope_id: &str) -> String {
        if self.sealed {
            self.tag("scope", scope_id)
        } else {
            scope_id.to_string()
        }
    }

    fn id_col(&self, link_id: &str, id: &str) -> String {
        if self.sealed {
            self.tag(&format!("id:{link_id}"), id)
        } else {
            id.to_string()
        }
    }

    fn opt_tag(&self, domain: &str, value: Option<&str>) -> Option<String> {
        let v = value?;
        Some(if self.sealed {
            self.tag(domain, v)
        } else {
            v.to_string()
        })
    }

    fn encode_row(&self, link_col: &str, id_col: &str, message: &Value) -> Result<Vec<u8>, String> {
        let raw = serde_json::to_vec(message).map_err(|e| format!("Invalid message JSON: {e}"))?;
        if raw.len() > MAX_ROW_BYTES {
            return Err("Message record is too large".into());
        }
        if !self.sealed {
            return Ok(raw);
        }
        let aad = format!("ghostly-msg-sqlite/row/v1\n{link_col}\n{id_col}");
        seal_blob(self.enc_key.as_ref().expect("unlocked"), &aad, &raw)
    }

    fn decode_row(&self, link_col: &str, id_col: &str, payload: &[u8]) -> Result<Value, String> {
        let raw = if !self.sealed {
            payload
        } else {
            let aad = format!("ghostly-msg-sqlite/row/v1\n{link_col}\n{id_col}");
            return open_blob(
                self.enc_key.as_ref().expect("unlocked"),
                &aad,
                payload,
                "A sealed message row could not be opened: it was changed, or it belongs to another record",
            )
            .and_then(|plain| {
                serde_json::from_slice(&plain).map_err(|e| format!("Damaged message row: {e}"))
            });
        };
        serde_json::from_slice(raw).map_err(|e| format!("Damaged message row: {e}"))
    }

    fn encode_summary_label(&self, link_col: &str, link_id: &str) -> Result<Vec<u8>, String> {
        let plain = link_id.as_bytes();
        if !self.sealed {
            return Ok(plain.to_vec());
        }
        let aad = format!("ghostly-msg-sqlite/summary/v1\n{link_col}");
        seal_blob(self.enc_key.as_ref().expect("unlocked"), &aad, plain)
    }

    fn decode_summary_label(&self, link_col: &str, label: &[u8]) -> Result<String, String> {
        if !self.sealed {
            return String::from_utf8(label.to_vec())
                .map_err(|e| format!("Damaged chat summary label: {e}"));
        }
        let aad = format!("ghostly-msg-sqlite/summary/v1\n{link_col}");
        let plain = open_blob(
            self.enc_key.as_ref().expect("unlocked"),
            &aad,
            label,
            "A sealed chat summary could not be opened",
        )?;
        String::from_utf8(plain).map_err(|e| format!("Damaged chat summary label: {e}"))
    }
}

fn is_combining_mark(ch: char) -> bool {
    const GC: icu_properties::CodePointMapDataBorrowed<'static, GeneralCategory> =
        CodePointMapData::<GeneralCategory>::new();
    matches!(
        GC.get(ch),
        GeneralCategory::NonspacingMark
            | GeneralCategory::SpacingMark
            | GeneralCategory::EnclosingMark
    )
}

/// Matches `foldText` in `packages/browser/src/shared/fold.ts`: NFKD, whole-string lowercased
/// (preserving Unicode context-dependent rules such as Greek `Final_Sigma`), combining marks removed.
pub fn fold_text(text: &str) -> String {
    const NFKD: DecomposingNormalizerBorrowed<'static> = DecomposingNormalizerBorrowed::new_nfkd();
    NFKD.normalize(text)
        .to_lowercase()
        .chars()
        .filter(|c| !is_combining_mark(*c))
        .collect()
}

fn loose(folded: &str) -> String {
    folded
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '~' | '|' | '`' | '[' | ']'))
        .collect()
}

/// Matches ECMAScript `WhiteSpace | LineTerminator` (`String.prototype.trim` and `\s`), which
/// includes `U+FEFF` (BOM) and excludes `U+0085` (NEL), unlike Rust `char::is_whitespace`.
fn is_js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

/// Matches `folded.replace(/\]\([^)\s]*\)/g, "]")` in `storagePort.ts`.
fn strip_markdown_links(folded: &str) -> String {
    let bytes = folded.as_bytes();
    let mut out = String::with_capacity(folded.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b']' && i + 1 < bytes.len() && bytes[i + 1] == b'(' {
            let rest = &folded[i + 2..];
            let mut closed_at = None;
            for (offset, ch) in rest.char_indices() {
                if ch == ')' {
                    closed_at = Some(offset);
                    break;
                }
                if is_js_space(ch) {
                    break;
                }
            }
            if let Some(end) = closed_at {
                out.push(']');
                i += 2 + end + 1;
                continue;
            }
        }
        let ch = folded[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    out
}

pub fn normalize_search_query(query: &str) -> String {
    loose(&fold_text(query.trim_matches(is_js_space)))
}

fn is_join_notice(text: &str) -> bool {
    if text == "👋 joined" {
        return true;
    }
    let Some(rest) = text.strip_prefix("👋 ") else {
        return false;
    };
    let Some(mid) = rest.strip_suffix(" joined") else {
        return false;
    };
    !mid.is_empty()
        && !mid
            .chars()
            .any(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

fn is_refusal_id(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("peer_") else {
        return false;
    };
    if let Some(digits) = rest.strip_suffix("_refused") {
        return !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit());
    }
    if let Some(hex) = rest.strip_prefix("spent_") {
        return hex.len() == 32
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'));
    }
    false
}

fn matches_refusal_text(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("Could not receive ") else {
        return false;
    };
    let Some((what, reason)) = rest.split_once(": ") else {
        return false;
    };
    if reason.is_empty() {
        return false;
    }
    if what == "a payment" || what == "Fedimint ecash" {
        return true;
    }
    let digits_part = what
        .strip_suffix(" test sats")
        .or_else(|| what.strip_suffix(" sats"));
    let Some(num) = digits_part else {
        return false;
    };
    let mut chars = num.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_digit()
        && chars.all(|c| {
            c.is_ascii_digit() || matches!(c, '.' | ',' | '\'' | '\u{00a0}' | '\u{202f}' | ' ')
        })
}

fn is_truthy(val: Option<&Value>) -> bool {
    match val {
        None | Some(Value::Null) | Some(Value::Bool(false)) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::Bool(true)) | Some(Value::Array(_)) | Some(Value::Object(_)) => true,
    }
}

fn is_payment_refusal(msg: &Map<String, Value>) -> bool {
    let Some(id) = msg.get("id").and_then(Value::as_str) else {
        return false;
    };
    if !is_refusal_id(id) {
        return false;
    }
    if msg
        .get("details")
        .and_then(Value::as_object)
        .is_some_and(|d| is_truthy(d.get("wire")))
        || is_truthy(msg.get("edit"))
    {
        return false;
    }
    if let Some(notice) = msg.get("notice").and_then(Value::as_object) {
        if notice.get("type").and_then(Value::as_str) == Some("paymentRefused")
            && notice
                .get("reason")
                .and_then(Value::as_str)
                .is_some_and(|r| !r.trim().is_empty())
        {
            return true;
        }
    }
    msg.get("text")
        .and_then(Value::as_str)
        .is_some_and(matches_refusal_text)
}

fn is_system_line(msg: &Map<String, Value>) -> bool {
    let join = msg
        .get("text")
        .and_then(Value::as_str)
        .is_some_and(is_join_notice)
        && (msg.get("sender").and_then(Value::as_str) == Some("me")
            || msg.get("joinLine").and_then(Value::as_bool) == Some(true));
    join || is_payment_refusal(msg)
}

fn is_sealed_field(val: &Value) -> bool {
    let Some(obj) = val.as_object() else {
        return false;
    };
    obj.get("v").and_then(Value::as_u64) == Some(2)
        && obj.get("iv").and_then(Value::as_str).is_some()
        && obj.get("ct").and_then(Value::as_str).is_some()
}

pub fn searchable_message_texts(message: &Value) -> Vec<String> {
    let Some(obj) = message.as_object() else {
        return Vec::new();
    };
    if is_truthy(obj.get("paymentId"))
        || is_truthy(obj.get("event"))
        || is_truthy(obj.get("groupPay"))
        || is_system_line(obj)
    {
        return Vec::new();
    }
    if let Some(file) = obj.get("file") {
        if is_truthy(Some(file)) {
            return match file
                .as_object()
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
            {
                Some(name) => vec![loose(&fold_text(name))],
                None => Vec::new(),
            };
        }
    }
    let Some(text_val) = obj.get("text") else {
        return Vec::new();
    };
    if is_sealed_field(text_val) {
        return Vec::new();
    }
    let Some(text) = text_val.as_str() else {
        return Vec::new();
    };
    if text.is_empty() {
        return Vec::new();
    }
    let folded = fold_text(text);
    let shown = loose(&strip_markdown_links(&folded));
    let with_links = loose(&folded);
    if shown == with_links {
        vec![shown]
    } else {
        vec![shown, with_links]
    }
}

pub fn message_matches_search(message: &Value, normalized_query: &str) -> bool {
    if normalized_query.is_empty() {
        return false;
    }
    searchable_message_texts(message)
        .iter()
        .any(|variant| variant.contains(normalized_query))
}

fn fts_body_of(message: &Value) -> String {
    let parts: Vec<String> = searchable_message_texts(message)
        .into_iter()
        .map(|p| p.replace('\0', ""))
        .filter(|p| !p.is_empty())
        .collect();
    parts.join("\n\n")
}

/// `carriesEscrowBlock` of `packages/browser/src/shared/plsEscrowFilter.ts`: a ```` ```pls-escrow ```` or
/// ```` ```pls-market ```` fence in the text, or an escrow status card. The engine reads these rows of a chat through
/// `get_escrow_block_messages` instead of its whole history, so this must accept exactly what that test accepts.
fn carries_escrow_block(message: &Value) -> bool {
    if let Some(text) = message.get("text").and_then(Value::as_str) {
        if text.contains("```pls-escrow") || text.contains("```pls-market") {
            return true;
        }
    }
    message
        .get("card")
        .and_then(|card| card.get("kind"))
        .and_then(Value::as_str)
        == Some("escrow")
}

fn fts_trigram_phrase(query: &str) -> String {
    format!("\"{}\"", query.replace('"', "\"\""))
}

fn fts_scope_token(link_id: &str) -> String {
    let digest = Sha256::digest(link_id.as_bytes());
    let mut hex = String::with_capacity(12);
    for byte in &digest[..6] {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

#[derive(Clone, Copy)]
struct RowFlags {
    ts: f64,
    has_file: i64,
    has_frame: i64,
    waiting_send: i64,
    card_due: i64,
    undelivered: i64,
    said_at: f64,
    peer_at: f64,
    mention_at: f64,
}

fn row_flags(message: &Value) -> RowFlags {
    let obj = message.as_object();
    let ts = obj
        .and_then(|o| o.get("timestamp"))
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(0.0);
    let has_event = obj.is_some_and(|o| is_truthy(o.get("event")));
    let has_group_pay = obj.is_some_and(|o| is_truthy(o.get("groupPay")));
    let is_said = !has_event && !has_group_pay;
    let sender = obj.and_then(|o| o.get("sender")).and_then(Value::as_str);
    let delivery = obj.and_then(|o| o.get("delivery")).and_then(Value::as_str);
    let has_file = obj.is_some_and(|o| o.get("file").is_some_and(|v| !v.is_null()));
    let has_frame = obj.is_some_and(|o| o.get("frame").is_some_and(|v| !v.is_null()));
    let has_pay = obj.is_some_and(|o| is_truthy(o.get("paymentId")));
    let card_restore = obj
        .and_then(|o| o.get("cardRestore"))
        .and_then(Value::as_str);
    let buttons_restore = obj
        .and_then(|o| o.get("buttonsRestore"))
        .and_then(Value::as_str);
    let mentioned = obj
        .and_then(|o| o.get("mentioned"))
        .and_then(Value::as_bool)
        == Some(true);
    let mentioned_by_edit = obj
        .and_then(|o| o.get("mentionedByEdit"))
        .and_then(Value::as_bool)
        == Some(true);

    RowFlags {
        ts,
        has_file: i64::from(has_file),
        has_frame: i64::from(has_frame),
        waiting_send: i64::from(
            sender == Some("me") && delivery == Some("waiting") && (has_file || has_pay),
        ),
        card_due: i64::from(
            sender == Some("me")
                && (card_restore == Some("due")
                    || (card_restore.is_none() && buttons_restore == Some("due"))),
        ),
        undelivered: i64::from(
            sender == Some("me") && delivery.is_some_and(|d| !d.is_empty() && d != "delivered"),
        ),
        said_at: if is_said { ts } else { 0.0 },
        peer_at: if is_said && sender != Some("me") {
            ts
        } else {
            0.0
        },
        mention_at: if mentioned && !mentioned_by_edit {
            ts
        } else {
            0.0
        },
    }
}

fn msg_timestamp(msg: &Value) -> f64 {
    msg.get("timestamp")
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
        .unwrap_or(0.0)
}

fn msg_id(msg: &Value) -> &str {
    msg.get("id").and_then(Value::as_str).unwrap_or("")
}

/// Ids compare as the app's strings do, by UTF-16 code unit (the web store's order). That is byte order for ASCII ids,
/// but a character past U+FFFF (an emoji) comes before one in U+E000..U+FFFF in UTF-16 and after it in UTF-8 (SQL).
fn cmp_ids(a: &str, b: &str) -> std::cmp::Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn sort_messages_asc(a: &Value, b: &Value) -> std::cmp::Ordering {
    msg_timestamp(a)
        .total_cmp(&msg_timestamp(b))
        .then_with(|| cmp_ids(msg_id(a), msg_id(b)))
}

fn sort_messages_desc(a: &Value, b: &Value) -> std::cmp::Ordering {
    sort_messages_asc(b, a)
}

#[derive(Clone)]
struct CandidateMeta {
    rowid: i64,
    link_id: String,
    sort_ts: f64,
    id: String,
}

struct SearchWalk<'a> {
    normalized: &'a str,
    limit: usize,
    max_scan: Option<usize>,
    matches: Vec<Value>,
    scanned: usize,
    last_inspected: Option<MessageSearchCursor>,
    stopped: bool,
}

impl SearchWalk<'_> {
    fn into_page(self) -> MessageSearchPage {
        MessageSearchPage {
            messages: self.matches,
            next_cursor: if self.stopped {
                self.last_inspected
            } else {
                None
            },
            scanned: self.scanned,
        }
    }
}

fn sort_meta_desc(a: &CandidateMeta, b: &CandidateMeta) -> std::cmp::Ordering {
    b.sort_ts
        .total_cmp(&a.sort_ts)
        .then_with(|| b.id.cmp(&a.id))
}

#[derive(Default)]
struct SummaryAcc {
    link_id: String,
    link_col: String,
    d_count: i64,
    d_file: i64,
    d_frame: i64,
    d_waiting: i64,
    d_card_due: i64,
    d_undelivered: i64,
    max_message_at: f64,
    max_said_at: f64,
    max_peer_at: f64,
    max_mention_at: f64,
    recompute: SummaryRecompute,
}

/// Which of a summary's timestamps may have dropped and are read back from the rows; the others keep the summary's
/// value (or the batch's newer one). A chat nobody was ever mentioned in never looks for a mention, so the scan stops
/// a few rows back instead of reading the whole chat.
#[derive(Default, Clone, Copy)]
struct SummaryRecompute {
    message: bool,
    said: bool,
    peer: bool,
    mention: bool,
}

impl SummaryRecompute {
    fn any(self) -> bool {
        self.message || self.said || self.peer || self.mention
    }
}

struct SummaryRow {
    link_id: String,
    link_label: Vec<u8>,
    message_count: i64,
    file_count: i64,
    framed_count: i64,
    waiting_send_count: i64,
    card_due_count: i64,
    undelivered_count: i64,
    last_message_at: f64,
    last_said_at: f64,
    last_peer_at: f64,
    last_mention_at: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessageCursor {
    pub timestamp: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessagePage {
    pub messages: Vec<Value>,
    pub more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchCursor {
    pub link_id: String,
    pub timestamp: f64,
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchPage {
    pub messages: Vec<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<MessageSearchCursor>,
    /// Rows this call inspected, so a caller that calls again can keep its whole `max_scan` budget.
    #[serde(default)]
    pub scanned: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatMessageSummary {
    pub link_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub newest_row: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_peer_message: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_mention_message: Option<Value>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ChatSummary {
    pub link_id: String,
    pub message_count: i64,
    pub file_count: i64,
    pub framed_count: i64,
    pub waiting_send_count: i64,
    pub card_due_count: i64,
    pub undelivered_count: i64,
    pub last_message_at: f64,
    pub last_said_at: f64,
    pub last_peer_at: f64,
    pub last_mention_at: f64,
}

#[derive(Debug, Clone, Default)]
pub struct SqliteStoreOptions {
    pub sealed: bool,
    pub key: Option<[u8; SEAL_KEY_BYTES]>,
    pub busy_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenStoreResult {
    pub migrated_from_legacy: bool,
    pub sealed: bool,
    pub locked: bool,
    pub message_count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WriteStoreResult {
    pub added: bool,
    pub count: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryUpdate {
    pub link_id: String,
    pub id: String,
    pub delivery: String,
    #[serde(default)]
    pub delivery_error: Option<String>,
    #[serde(default)]
    pub via: Option<String>,
    #[serde(default)]
    pub resend_until: Option<f64>,
    #[serde(default)]
    pub has_resend_until: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum QueryOp {
    #[serde(rename_all = "camelCase")]
    HasMessage { link_id: String, id: String },
    #[serde(rename_all = "camelCase")]
    GetMessage { link_id: String, id: String },
    #[serde(rename_all = "camelCase")]
    GetMessagesById { link_id: String, ids: Vec<String> },
    #[serde(rename_all = "camelCase")]
    GetMessages { link_id: String },
    #[serde(rename_all = "camelCase")]
    GetAllMessages,
    #[serde(rename_all = "camelCase")]
    GetMessagePage {
        link_id: String,
        limit: usize,
        before: Option<MessageCursor>,
        after: Option<MessageCursor>,
    },
    #[serde(rename_all = "camelCase")]
    FindByFileId { link_id: String, file_id: String },
    #[serde(rename_all = "camelCase")]
    FindByPaymentId {
        link_id: String,
        payment_id: String,
        sender: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    FindByWireId { link_id: String, wire_id: String },
    #[serde(rename_all = "camelCase")]
    FindByReplyTo {
        link_id: String,
        target_message_id: String,
    },
    #[serde(rename_all = "camelCase")]
    GetCardMessages,
    #[serde(rename_all = "camelCase")]
    GetFileMessages { link_id: String },
    #[serde(rename_all = "camelCase")]
    GetFramedMessages { link_id: String },
    #[serde(rename_all = "camelCase")]
    GetEscrowBlockMessages { link_id: String },
    #[serde(rename_all = "camelCase")]
    GetMessageSummary {
        link_id: String,
        need_mention: Option<bool>,
        skip_id: Option<String>,
        scan_limit: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    SearchMessages {
        query: String,
        link_id: Option<String>,
        link_ids: Option<Vec<String>>,
        limit: usize,
        cursor: Option<MessageSearchCursor>,
        max_scan: Option<usize>,
    },
    #[serde(rename_all = "camelCase")]
    SearchChats {
        link_ids: Vec<String>,
        query: String,
    },
    #[serde(rename_all = "camelCase")]
    GetChatSummary { link_id: String },
    #[serde(rename_all = "camelCase")]
    GetAllChatSummaries,
    #[serde(rename_all = "camelCase")]
    GetDiskUsage,
}

fn check_id_part(part: &str, label: &str) -> Result<(), String> {
    if part.is_empty() || part.len() > MAX_ID_PART || part.contains('\0') {
        return Err(format!("Invalid {label}"));
    }
    Ok(())
}

fn validate_message(message: &Value) -> Result<(&str, &str), String> {
    let obj = message
        .as_object()
        .ok_or_else(|| "Message must be a JSON object".to_string())?;
    let link_id = obj
        .get("linkId")
        .and_then(Value::as_str)
        .ok_or_else(|| "Message linkId is required".to_string())?;
    let id = obj
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Message id is required".to_string())?;
    check_id_part(link_id, "linkId")?;
    check_id_part(id, "message id")?;
    Ok((link_id, id))
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("Could not create message store folder: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

fn tighten_file_modes(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            let dir = path.parent().unwrap_or_else(|| Path::new("."));
            for suffix in ["", "-wal", "-shm"] {
                let candidate = dir.join(format!("{name}{suffix}"));
                if candidate.exists() {
                    let _ = fs::set_permissions(&candidate, fs::Permissions::from_mode(0o600));
                }
            }
        }
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Validates `space` (`check_space` + single normal path component) and returns `<base>/<space>/messages.sqlite`.
pub fn db_path_for(base: &Path, space: &str) -> Result<PathBuf, String> {
    check_space(space)?;
    let mut components = Path::new(space).components();
    match (components.next(), components.next()) {
        (Some(Component::Normal(_)), None) => {}
        _ => return Err("Invalid profile space".into()),
    }
    Ok(base.join(space).join("messages.sqlite"))
}

pub struct SqliteMessageStore {
    conn: Connection,
    path: Option<PathBuf>,
    seal: MessageStoreSeal,
}

impl SqliteMessageStore {
    #[cfg(test)]
    pub fn open_in_memory(options: SqliteStoreOptions) -> Result<Self, String> {
        let conn = Connection::open_in_memory().map_err(|e| format!("SQLite open failed: {e}"))?;
        Self::init(conn, None, options)
    }

    pub fn open(path: &Path, options: SqliteStoreOptions) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            if let Some(grand) = parent.parent() {
                ensure_private_dir(grand)?;
            }
            ensure_private_dir(parent)?;
        }
        {
            let mut open_opts = OpenOptions::new();
            open_opts.create(true).append(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                open_opts.mode(0o600);
            }
            open_opts
                .open(path)
                .map_err(|e| format!("Could not create SQLite file: {e}"))?;
        }
        tighten_file_modes(path);
        let conn = Connection::open(path).map_err(|e| format!("SQLite open failed: {e}"))?;
        Self::init(conn, Some(path.to_path_buf()), options)
    }

    fn init(
        conn: Connection,
        path: Option<PathBuf>,
        mut options: SqliteStoreOptions,
    ) -> Result<Self, String> {
        let busy = options.busy_timeout_ms.unwrap_or(5_000).min(60_000);
        conn.execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA secure_delete = ON;
             PRAGMA busy_timeout = {busy};"
        ))
        .map_err(|e| format!("SQLite pragma setup failed: {e}"))?;
        if let Some(ref p) = path {
            tighten_file_modes(p);
        }

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value) WITHOUT ROWID;
             CREATE TABLE IF NOT EXISTS messages (
               rowid INTEGER PRIMARY KEY, link_id TEXT NOT NULL, scope_id TEXT NOT NULL, id TEXT NOT NULL,
               sort_ts REAL NOT NULL, sender TEXT, file_id TEXT, payment_id TEXT, wire_id TEXT,
               reply_to TEXT, reply_ref TEXT, card_kind TEXT, frame_t TEXT,
               waiting_send INTEGER NOT NULL DEFAULT 0, card_due INTEGER NOT NULL DEFAULT 0,
               payload BLOB NOT NULL, UNIQUE (link_id, id)
             );
             CREATE INDEX IF NOT EXISTS idx_messages_link_time ON messages (link_id, sort_ts, id);
             CREATE INDEX IF NOT EXISTS idx_messages_link_file ON messages (link_id, file_id, sort_ts, id) WHERE file_id IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_messages_link_payment ON messages (link_id, payment_id, sort_ts, id) WHERE payment_id IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_messages_scope_wire ON messages (scope_id, wire_id, sort_ts, id) WHERE wire_id IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_messages_link_reply ON messages (link_id, reply_to, sort_ts, id) WHERE reply_to IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_messages_link_reply_ref ON messages (link_id, reply_ref, sort_ts, id) WHERE reply_ref IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_messages_card_kind ON messages (card_kind, sort_ts, id) WHERE card_kind IS NOT NULL;
             CREATE INDEX IF NOT EXISTS idx_messages_link_frame ON messages (link_id, frame_t, sort_ts, id) WHERE frame_t IS NOT NULL;
             CREATE TABLE IF NOT EXISTS chat_summaries (
               link_id TEXT PRIMARY KEY, link_label BLOB NOT NULL,
               message_count INTEGER NOT NULL DEFAULT 0, file_count INTEGER NOT NULL DEFAULT 0,
               framed_count INTEGER NOT NULL DEFAULT 0, waiting_send_count INTEGER NOT NULL DEFAULT 0,
               card_due_count INTEGER NOT NULL DEFAULT 0, undelivered_count INTEGER NOT NULL DEFAULT 0,
               last_message_at REAL NOT NULL DEFAULT 0, last_said_at REAL NOT NULL DEFAULT 0,
               last_peer_at REAL NOT NULL DEFAULT 0, last_mention_at REAL NOT NULL DEFAULT 0
             ) WITHOUT ROWID;
             CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
               scope_tok, body, tokenize = 'trigram', content = '', contentless_delete = 1
             );",
        )
        .map_err(|e| format!("SQLite schema setup failed: {e}"))?;

        let mut store = Self {
            conn,
            path,
            seal: MessageStoreSeal::new(options.sealed),
        };

        let stored_version = store.get_meta_i64("schema_version")?;
        if let Some(v) = stored_version {
            if v > SCHEMA_VERSION {
                return Err(format!(
                    "This profile's SQLite message store is version {v}; this build reads up to {SCHEMA_VERSION}"
                ));
            }
        }
        let stored_sealed = store.get_meta_i64("sealed")?;
        if stored_sealed == Some(1) && !options.sealed {
            return Err(
                "This profile's SQLite message store is sealed; open it with sealed: true".into(),
            );
        }
        if stored_sealed == Some(0) && options.sealed && store.raw_message_count()? > 0 {
            return Err(
                "Cannot open a non-empty unsealed message store as sealed without migrating its rows".into(),
            );
        }

        if let Some(v) = stored_version {
            if v < SCHEMA_VERSION {
                store.in_tx(|s| {
                    s.conn
                        .execute_batch(
                            "DROP TABLE IF EXISTS messages_fts;
                             CREATE VIRTUAL TABLE messages_fts USING fts5(scope_tok, body, tokenize = 'trigram', content = '', contentless_delete = 1);",
                        )
                        .map_err(|e| format!("FTS rebuild failed: {e}"))?;
                    if !s.seal.sealed {
                        let rows: Vec<(i64, String, String, Vec<u8>)> = {
                            let mut stmt = s
                                .conn
                                .prepare("SELECT rowid, link_id, id, payload FROM messages")
                                .map_err(|e| e.to_string())?;
                            let mapped = stmt
                                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                                .map_err(|e| e.to_string())?;
                            mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
                        };
                        for (rowid, link_id, id, payload) in rows {
                            let decoded = s.seal.decode_row(&link_id, &id, &payload)?;
                            let body = fts_body_of(&decoded);
                            if !body.is_empty() {
                                s.conn
                                    .execute(
                                        "INSERT INTO messages_fts (rowid, scope_tok, body) VALUES (?1, ?2, ?3)",
                                        params![rowid, fts_scope_token(&link_id), body],
                                    )
                                    .map_err(|e| e.to_string())?;
                            }
                        }
                    }
                    s.set_meta_i64("schema_version", SCHEMA_VERSION)
                })?;
            }
        } else {
            store.set_meta_i64("schema_version", SCHEMA_VERSION)?;
        }

        store.set_meta_i64("sealed", i64::from(options.sealed))?;
        store.open_escrow_block_index()?;
        if store.seal.sealed {
            if store.fts_row_count()? > 0 {
                store
                    .conn
                    .execute("DELETE FROM messages_fts", [])
                    .map_err(|e| e.to_string())?;
            }
            if let Some(mut key) = options.key.take() {
                let res = store.unlock(&key);
                key.fill(0);
                res?;
            }
        }
        if let Some(ref p) = store.path {
            tighten_file_modes(p);
        }
        Ok(store)
    }

    pub fn sealed(&self) -> bool {
        self.seal.sealed
    }

    pub fn locked(&self) -> bool {
        self.seal.locked()
    }

    pub fn lock(&mut self) {
        self.seal.lock();
    }

    pub fn unlock(&mut self, master_key: &[u8]) -> Result<(), String> {
        let existing: Option<Vec<u8>> = self
            .conn
            .query_row(
                "SELECT value FROM meta WHERE name = ?1",
                params![KEY_CHECK_NAME],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        let mut to_write: Option<Vec<u8>> = None;
        self.seal.unlock(
            master_key,
            || Ok(existing),
            |sealed_bytes| {
                to_write = Some(sealed_bytes.to_vec());
                Ok(())
            },
        )?;
        if let Some(bytes) = to_write {
            self.conn
                .execute(
                    "INSERT OR REPLACE INTO meta (name, value) VALUES (?1, ?2)",
                    params![KEY_CHECK_NAME, bytes],
                )
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }

    pub fn fts_row_count(&self) -> Result<u64, String> {
        let count: i64 = self
            .conn
            .query_row("SELECT count(*) FROM messages_fts", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(count.max(0) as u64)
    }

    pub fn raw_message_count(&self) -> Result<u64, String> {
        let count: i64 = self
            .conn
            .query_row("SELECT count(*) FROM messages", [], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        Ok(count.max(0) as u64)
    }

    /// Whether any message is left: one row read, where `raw_message_count` walks the whole store.
    fn has_any_message(&self) -> Result<bool, String> {
        self.conn
            .query_row("SELECT EXISTS (SELECT 1 FROM messages)", [], |r| r.get(0))
            .map_err(|e| e.to_string())
    }

    pub fn is_migrated_from_legacy(&self) -> Result<bool, String> {
        Ok(self.get_meta_i64("migrated_from_legacy")? == Some(1))
    }

    pub fn mark_migrated_from_legacy(&mut self) -> Result<(), String> {
        self.set_meta_i64("migrated_from_legacy", 1)
    }

    pub fn sync(&self) -> Result<(), String> {
        let _: (i64, i64, i64) = self
            .conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .map_err(|e| e.to_string())?;
        if let Some(ref p) = self.path {
            tighten_file_modes(p);
        }
        Ok(())
    }

    pub fn scrub(&self) -> Result<(), String> {
        self.conn
            .execute_batch("VACUUM;")
            .map_err(|e| format!("VACUUM failed: {e}"))?;
        self.sync()
    }

    pub fn has_message(&self, link_id: &str, id: &str) -> Result<bool, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        check_id_part(id, "message id")?;
        let l_col = self.seal.link_col(link_id);
        let i_col = self.seal.id_col(link_id, id);
        let mut stmt = self
            .conn
            .prepare_cached("SELECT 1 FROM messages WHERE link_id = ?1 AND id = ?2")
            .map_err(|e| e.to_string())?;
        Ok(stmt
            .query_row(params![l_col, i_col], |_| Ok(()))
            .optional()
            .map_err(|e| e.to_string())?
            .is_some())
    }

    pub fn get_message(&self, link_id: &str, id: &str) -> Result<Option<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        check_id_part(id, "message id")?;
        let l_col = self.seal.link_col(link_id);
        let i_col = self.seal.id_col(link_id, id);
        let mut stmt = self
            .conn
            .prepare_cached("SELECT payload FROM messages WHERE link_id = ?1 AND id = ?2")
            .map_err(|e| e.to_string())?;
        let payload: Option<Vec<u8>> = stmt
            .query_row(params![l_col, i_col], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        payload
            .map(|bytes| self.seal.decode_row(&l_col, &i_col, &bytes))
            .transpose()
    }

    pub fn get_messages_by_id(
        &self,
        link_id: &str,
        ids: &[String],
    ) -> Result<Vec<Option<Value>>, String> {
        self.seal.ensure_unlocked()?;
        if ids.len() > MAX_IDS_LOOKUP {
            return Err("Too many message ids requested at once".into());
        }
        if ids.is_empty() {
            return Ok(Vec::new());
        }
        check_id_part(link_id, "linkId")?;
        let l_col = self.seal.link_col(link_id);
        let mut out: Vec<Option<Value>> = vec![None; ids.len()];
        let mut positions: HashMap<String, Vec<usize>> = HashMap::new();
        let mut unique: Vec<String> = Vec::new();
        for (at, id) in ids.iter().enumerate() {
            check_id_part(id, "message id")?;
            let i_col = self.seal.id_col(link_id, id);
            positions
                .entry(i_col.clone())
                .or_insert_with(|| {
                    unique.push(i_col);
                    Vec::new()
                })
                .push(at);
        }
        for chunk in unique.chunks(READ_MANY) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(", ");
            let sql = format!(
                "SELECT id, payload FROM messages WHERE link_id = ? AND id IN ({placeholders})"
            );
            let mut args: Vec<SqlValue> = Vec::with_capacity(1 + chunk.len());
            args.push(SqlValue::Text(l_col.clone()));
            for id_col in chunk {
                args.push(SqlValue::Text(id_col.clone()));
            }
            let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params_from_iter(args), |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
                })
                .map_err(|e| e.to_string())?;
            for row in rows {
                let (row_id, payload) = row.map_err(|e| e.to_string())?;
                let decoded = self.seal.decode_row(&l_col, &row_id, &payload)?;
                if let Some(slots) = positions.get(&row_id) {
                    for &slot in slots {
                        out[slot] = Some(decoded.clone());
                    }
                }
            }
        }
        Ok(out)
    }

    pub fn get_messages(&self, link_id: &str) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        let l_col = self.seal.link_col(link_id);
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![l_col], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut messages = Vec::new();
        for row in rows {
            let (row_id, payload) = row.map_err(|e| e.to_string())?;
            messages.push(self.seal.decode_row(&l_col, &row_id, &payload)?);
        }
        if self.seal.sealed || messages.iter().any(|m| !msg_id(m).is_ascii()) {
            messages.sort_by(sort_messages_asc);
        }
        Ok(messages)
    }

    pub fn get_all_messages(&self) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        let summaries = self.get_all_chat_summaries()?;
        let mut all = Vec::new();
        for summary in summaries {
            all.extend(self.get_messages(&summary.link_id)?);
        }
        Ok(all)
    }

    pub fn get_message_page(
        &self,
        link_id: &str,
        limit: usize,
        before: Option<&MessageCursor>,
        after: Option<&MessageCursor>,
    ) -> Result<MessagePage, String> {
        if let Some(after_cur) = after {
            return self.get_message_page_after(link_id, limit, after_cur, before);
        }
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        if limit == 0 || limit > MAX_PAGE_LIMIT {
            return Err("limit: a whole number of messages, at least 1".into());
        }
        let l_col = self.seal.link_col(link_id);
        if self.seal.sealed {
            return self.sealed_message_page(&l_col, limit, before);
        }
        let want = (limit + 1) as i64;
        let pairs: Vec<(String, Vec<u8>)> = match before {
            None => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts DESC, id DESC LIMIT ?2",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![l_col, want], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
            Some(MessageCursor {
                timestamp,
                id: None,
            }) => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT id, payload FROM messages WHERE link_id = ?1 AND sort_ts < ?2 ORDER BY sort_ts DESC, id DESC LIMIT ?3",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![l_col, timestamp, want], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
            Some(MessageCursor {
                timestamp,
                id: Some(before_id),
            }) => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT id, payload FROM messages WHERE link_id = ?1 AND (sort_ts, id) < (?2, ?3) ORDER BY sort_ts DESC, id DESC LIMIT ?4",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![l_col, timestamp, before_id, want], |r| {
                        Ok((r.get(0)?, r.get(1)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
        };
        // An ASCII id sorts the same in SQL (UTF-8) and UTF-16; a non-ASCII one may not, so its ties are ordered here.
        if before
            .and_then(|b| b.id.as_deref())
            .is_some_and(|id| !id.is_ascii())
            || pairs.iter().any(|(row_id, _)| !row_id.is_ascii())
        {
            return self.sealed_message_page(&l_col, limit, before);
        }
        let more = pairs.len() > limit;
        let mut messages = Vec::with_capacity(pairs.len().min(limit));
        for (row_id, payload) in pairs.into_iter().take(limit) {
            messages.push(self.seal.decode_row(&l_col, &row_id, &payload)?);
        }
        messages.reverse();
        Ok(MessagePage { messages, more })
    }

    pub fn get_message_page_after(
        &self,
        link_id: &str,
        limit: usize,
        after: &MessageCursor,
        before: Option<&MessageCursor>,
    ) -> Result<MessagePage, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        if limit == 0 || limit > MAX_PAGE_LIMIT {
            return Err("limit: a whole number of messages, at least 1".into());
        }
        let upper = before.map_or(f64::INFINITY, |b| b.timestamp);
        if after.timestamp > upper
            || (after.timestamp == upper
                && (after.id.is_none()
                    || before.and_then(|b| b.id.as_ref()).is_none()
                    || matches!(
                        (after.id.as_deref(), before.and_then(|b| b.id.as_deref())),
                        (Some(a), Some(b)) if cmp_ids(a, b).is_ge()
                    )))
        {
            return Ok(MessagePage {
                messages: Vec::new(),
                more: false,
            });
        }
        let l_col = self.seal.link_col(link_id);
        if self.seal.sealed {
            return self.sealed_message_page_after(&l_col, limit, after, before);
        }
        let mut clauses = vec!["link_id = ?"];
        let mut args: Vec<SqlValue> = vec![SqlValue::Text(l_col.clone())];
        match &after.id {
            None => {
                clauses.push("sort_ts > ?");
                args.push(SqlValue::Real(after.timestamp));
            }
            Some(after_id) => {
                clauses.push("(sort_ts, id) > (?, ?)");
                args.push(SqlValue::Real(after.timestamp));
                args.push(SqlValue::Text(after_id.clone()));
            }
        }
        if let Some(b) = before {
            match &b.id {
                None => {
                    clauses.push("sort_ts < ?");
                    args.push(SqlValue::Real(b.timestamp));
                }
                Some(before_id) => {
                    clauses.push("(sort_ts, id) < (?, ?)");
                    args.push(SqlValue::Real(b.timestamp));
                    args.push(SqlValue::Text(before_id.clone()));
                }
            }
        }
        args.push(SqlValue::Integer((limit + 1) as i64));
        let sql = format!(
            "SELECT id, payload FROM messages WHERE {} ORDER BY sort_ts ASC, id ASC LIMIT ?",
            clauses.join(" AND ")
        );
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let pairs: Vec<(String, Vec<u8>)> = stmt
            .query_map(params_from_iter(args), |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        // As in get_message_page: a non-ASCII id may sort otherwise in SQL, so its ties are ordered here.
        if [after.id.as_deref(), before.and_then(|b| b.id.as_deref())]
            .into_iter()
            .flatten()
            .any(|id| !id.is_ascii())
            || pairs.iter().any(|(row_id, _)| !row_id.is_ascii())
        {
            return self.sealed_message_page_after(&l_col, limit, after, before);
        }
        let more = pairs.len() > limit;
        let mut messages = Vec::with_capacity(pairs.len().min(limit));
        for (row_id, payload) in pairs.into_iter().take(limit) {
            messages.push(self.seal.decode_row(&l_col, &row_id, &payload)?);
        }
        Ok(MessagePage { messages, more })
    }

    pub fn find_by_file_id(&self, link_id: &str, file_id: &str) -> Result<Option<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        check_id_part(file_id, "fileId")?;
        let l_col = self.seal.link_col(link_id);
        let Some(f_col) = self.seal.opt_tag(&format!("file:{link_id}"), Some(file_id)) else {
            return Ok(None);
        };
        if !self.seal.sealed {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT id, payload FROM messages WHERE link_id = ?1 AND file_id = ?2 ORDER BY sort_ts ASC, id ASC LIMIT 1",
                )
                .map_err(|e| e.to_string())?;
            let row: Option<(String, Vec<u8>)> = stmt
                .query_row(params![l_col, f_col], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(|e| e.to_string())?;
            return row
                .map(|(row_id, payload)| self.seal.decode_row(&l_col, &row_id, &payload))
                .transpose();
        }
        let mut stmt = self
            .conn
            .prepare_cached("SELECT id, payload FROM messages WHERE link_id = ?1 AND file_id = ?2")
            .map_err(|e| e.to_string())?;
        let mut decoded =
            self.collect_decoded_link_rows(&mut stmt, params![l_col.clone(), f_col], &l_col)?;
        decoded.sort_by(sort_messages_asc);
        Ok(decoded.into_iter().next())
    }

    pub fn find_by_payment_id(
        &self,
        link_id: &str,
        payment_id: &str,
        sender: Option<&str>,
    ) -> Result<Option<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        check_id_part(payment_id, "paymentId")?;
        let l_col = self.seal.link_col(link_id);
        let Some(p_col) = self
            .seal
            .opt_tag(&format!("pay:{link_id}"), Some(payment_id))
        else {
            return Ok(None);
        };
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 AND payment_id = ?2 ORDER BY sort_ts ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let mut decoded =
            self.collect_decoded_link_rows(&mut stmt, params![l_col.clone(), p_col], &l_col)?;
        if self.seal.sealed {
            decoded.sort_by(sort_messages_asc);
        }
        Ok(match sender {
            Some(want) => decoded
                .into_iter()
                .find(|m| m.get("sender").and_then(Value::as_str) == Some(want)),
            None => decoded.into_iter().next(),
        })
    }

    pub fn find_by_wire_id(&self, scope_id: &str, wire_id: &str) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(scope_id, "linkId")?;
        check_id_part(wire_id, "wireId")?;
        let s_col = self.seal.scope_col(scope_id);
        let Some(w_col) = self
            .seal
            .opt_tag(&format!("wire:{scope_id}"), Some(wire_id))
        else {
            return Ok(Vec::new());
        };
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT link_id, id, payload FROM messages WHERE scope_id = ?1 AND wire_id = ?2 ORDER BY sort_ts ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![s_col, w_col], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut decoded = Vec::new();
        for row in rows {
            let (l_col, i_col, payload) = row.map_err(|e| e.to_string())?;
            decoded.push(self.seal.decode_row(&l_col, &i_col, &payload)?);
        }
        if self.seal.sealed {
            decoded.sort_by(sort_messages_asc);
        }
        Ok(decoded)
    }

    pub fn find_by_reply_to(
        &self,
        link_id: &str,
        target_message_id: &str,
    ) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        check_id_part(target_message_id, "targetMessageId")?;
        let l_col = self.seal.link_col(link_id);
        let Some(r_col) = self
            .seal
            .opt_tag(&format!("reply:{link_id}"), Some(target_message_id))
        else {
            return Ok(Vec::new());
        };
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 AND reply_to = ?2 ORDER BY sort_ts ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let mut decoded =
            self.collect_decoded_link_rows(&mut stmt, params![l_col.clone(), r_col], &l_col)?;
        if self.seal.sealed {
            decoded.sort_by(sort_messages_asc);
        }
        Ok(decoded)
    }

    pub fn get_card_messages(&self) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        let k0 = self.seal.opt_tag("cardKind", Some(CARD_KINDS[0])).unwrap();
        let k1 = self.seal.opt_tag("cardKind", Some(CARD_KINDS[1])).unwrap();
        let k2 = self.seal.opt_tag("cardKind", Some(CARD_KINDS[2])).unwrap();
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT link_id, id, payload FROM messages WHERE card_kind IN (?1, ?2, ?3) ORDER BY sort_ts ASC, id ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![k0, k1, k2], |r| {
                Ok((
                    r.get::<_, String>(0)?,
                    r.get::<_, String>(1)?,
                    r.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        let mut decoded = Vec::new();
        for row in rows {
            let (l_col, i_col, payload) = row.map_err(|e| e.to_string())?;
            decoded.push(self.seal.decode_row(&l_col, &i_col, &payload)?);
        }
        decoded.sort_by(sort_messages_asc);
        Ok(decoded)
    }

    pub fn get_file_messages(&self, link_id: &str) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        let l_col = self.seal.link_col(link_id);
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 AND file_id IS NOT NULL",
            )
            .map_err(|e| e.to_string())?;
        let mut decoded =
            self.collect_decoded_link_rows(&mut stmt, params![l_col.clone()], &l_col)?;
        decoded.sort_by(sort_messages_asc);
        Ok(decoded)
    }

    pub fn get_framed_messages(&self, link_id: &str) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        let l_col = self.seal.link_col(link_id);
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 AND frame_t IS NOT NULL",
            )
            .map_err(|e| e.to_string())?;
        let mut decoded =
            self.collect_decoded_link_rows(&mut stmt, params![l_col.clone()], &l_col)?;
        decoded.sort_by(sort_messages_asc);
        Ok(decoded)
    }

    /// The rows of `link_id` that `carries_escrow_block` accepts, oldest first, from `escrow_block_rows` (no
    /// whole-chat read).
    pub fn get_escrow_block_messages(&self, link_id: &str) -> Result<Vec<Value>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        self.index_pending_escrow_blocks()?;
        let l_col = self.seal.link_col(link_id);
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT m.id, m.payload FROM escrow_block_rows e JOIN messages m ON m.rowid = e.rowid WHERE e.link_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        let mut decoded =
            self.collect_decoded_link_rows(&mut stmt, params![l_col.clone()], &l_col)?;
        decoded.sort_by(sort_messages_asc);
        Ok(decoded)
    }

    pub fn get_message_summary(
        &self,
        link_id: &str,
        need_mention: Option<bool>,
        skip_id: Option<&str>,
        scan_limit: Option<usize>,
    ) -> Result<ChatMessageSummary, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        let want_mention = need_mention.unwrap_or_else(|| link_id.starts_with("group:"));
        let limit_cap = scan_limit.unwrap_or(DEFAULT_SUMMARY_SCAN);
        let mut newest_row: Option<Value> = None;
        let mut last_message: Option<Value> = None;
        let mut last_peer_message: Option<Value> = None;
        let mut last_mention_message: Option<Value> = None;
        let mut scanned = 0usize;
        let mut truncated = false;

        let all_found = |newest: &Option<Value>,
                         last: &Option<Value>,
                         peer: &Option<Value>,
                         mention: &Option<Value>| {
            newest.is_some()
                && last.is_some()
                && peer.is_some()
                && (!want_mention || mention.is_some())
        };

        let step = limit_cap.max(1).saturating_add(4).min(64);
        let mut before: Option<MessageCursor> = None;
        'outer: loop {
            let page = self.get_message_page(link_id, step, before.as_ref(), None)?;
            if page.messages.is_empty() {
                break;
            }
            for row in page.messages.iter().rev() {
                if skip_id.is_some_and(|skip| msg_id(row) == skip) {
                    continue;
                }
                if all_found(
                    &newest_row,
                    &last_message,
                    &last_peer_message,
                    &last_mention_message,
                ) {
                    break 'outer;
                }
                if scanned >= limit_cap {
                    truncated = true;
                    break 'outer;
                }
                scanned += 1;
                if newest_row.is_none() {
                    newest_row = Some(row.clone());
                }
                let obj = row.as_object();
                let is_ordinary =
                    !obj.is_some_and(|o| is_truthy(o.get("event")) || is_truthy(o.get("groupPay")));
                if is_ordinary {
                    if last_message.is_none() {
                        last_message = Some(row.clone());
                    }
                    if obj.and_then(|o| o.get("sender")).and_then(Value::as_str) != Some("me")
                        && last_peer_message.is_none()
                    {
                        last_peer_message = Some(row.clone());
                    }
                }
                if want_mention
                    && obj
                        .and_then(|o| o.get("mentioned"))
                        .and_then(Value::as_bool)
                        == Some(true)
                    && obj
                        .and_then(|o| o.get("mentionedByEdit"))
                        .and_then(Value::as_bool)
                        != Some(true)
                    && last_mention_message.is_none()
                {
                    last_mention_message = Some(row.clone());
                }
                if all_found(
                    &newest_row,
                    &last_message,
                    &last_peer_message,
                    &last_mention_message,
                ) {
                    break 'outer;
                }
            }
            if !page.more {
                break;
            }
            let oldest = &page.messages[0];
            before = Some(MessageCursor {
                timestamp: msg_timestamp(oldest),
                id: Some(msg_id(oldest).to_string()),
            });
        }

        Ok(ChatMessageSummary {
            link_id: link_id.to_string(),
            newest_row,
            last_message,
            last_peer_message,
            last_mention_message,
            truncated,
        })
    }

    pub fn search_messages(
        &self,
        query: &str,
        link_id: Option<&str>,
        link_ids: Option<&[String]>,
        limit: usize,
        cursor: Option<&MessageSearchCursor>,
        max_scan: Option<usize>,
    ) -> Result<MessageSearchPage, String> {
        self.seal.ensure_unlocked()?;
        if query.len() > MAX_QUERY_BYTES {
            return Err("Search query is too long".into());
        }
        let normalized = normalize_search_query(query);
        if normalized.is_empty() || limit == 0 || limit > MAX_PAGE_LIMIT || max_scan == Some(0) {
            return Ok(MessageSearchPage {
                messages: Vec::new(),
                next_cursor: None,
                scanned: 0,
            });
        }
        let scopes = self.resolve_search_scopes(link_id, link_ids, cursor)?;
        if scopes.is_empty() {
            return Ok(MessageSearchPage {
                messages: Vec::new(),
                next_cursor: None,
                scanned: 0,
            });
        }
        let use_fts =
            !self.seal.sealed && normalized.chars().count() >= 3 && !normalized.contains('\0');
        if use_fts {
            self.search_via_bounded_fts(&normalized, &scopes, limit, cursor, max_scan)
        } else {
            self.search_via_scan(&normalized, &scopes, limit, cursor, max_scan)
        }
    }

    pub fn search_chats(&self, link_ids: &[String], query: &str) -> Result<Vec<String>, String> {
        self.seal.ensure_unlocked()?;
        if query.len() > MAX_QUERY_BYTES {
            return Err("Search query is too long".into());
        }
        if link_ids.is_empty() {
            return Ok(Vec::new());
        }
        let normalized = normalize_search_query(query);
        if normalized.is_empty() {
            return Ok(Vec::new());
        }
        let mut unique = Vec::new();
        let mut seen = HashSet::new();
        for id in link_ids {
            check_id_part(id, "linkId")?;
            if seen.insert(id.clone()) {
                unique.push(id.clone());
            }
        }
        let use_fts =
            !self.seal.sealed && normalized.chars().count() >= 3 && !normalized.contains('\0');
        if !use_fts {
            let mut hits = HashSet::new();
            for scope in &unique {
                if !self
                    .search_via_scan(&normalized, std::slice::from_ref(scope), 1, None, None)?
                    .messages
                    .is_empty()
                {
                    hits.insert(scope.clone());
                }
            }
            return Ok(link_ids
                .iter()
                .filter(|id| hits.contains(*id))
                .cloned()
                .collect());
        }

        let phrase = fts_trigram_phrase(&normalized);
        let probe = self.probe_fts(&format!("body : {phrase}"))?;
        if probe.is_empty() {
            return Ok(Vec::new());
        }
        let wanted: HashSet<String> = unique.iter().cloned().collect();
        let mut hits: HashSet<String> = HashSet::new();
        if probe.len() <= FTS_SELECTIVE_CAP {
            for meta in self.read_candidate_meta(&probe)? {
                if !wanted.contains(&meta.link_id) || hits.contains(&meta.link_id) {
                    continue;
                }
                let msg = self.read_candidate_message(&meta)?;
                if message_matches_search(&msg, &normalized) {
                    hits.insert(meta.link_id);
                    if hits.len() == wanted.len() {
                        break;
                    }
                }
            }
            return Ok(link_ids
                .iter()
                .filter(|id| hits.contains(*id))
                .cloned()
                .collect());
        }

        let mut get_by_rowid = self
            .conn
            .prepare_cached("SELECT link_id, id, payload FROM messages WHERE rowid = ?1")
            .map_err(|e| e.to_string())?;
        let mut iter_newest = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;

        for scope in &unique {
            let s_probe = self.probe_fts(&format!(
                "scope_tok : \"{}\" AND body : {phrase}",
                fts_scope_token(scope)
            ))?;
            if s_probe.is_empty() {
                continue;
            }
            let mut matched = false;
            for rowid in &s_probe {
                let row: Option<(String, String, Vec<u8>)> = get_by_rowid
                    .query_row(params![rowid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                    .optional()
                    .map_err(|e| e.to_string())?;
                if let Some((row_link, row_id, payload)) = row {
                    if row_link == *scope {
                        let msg = self.seal.decode_row(scope, &row_id, &payload)?;
                        if message_matches_search(&msg, &normalized) {
                            hits.insert(scope.clone());
                            matched = true;
                            break;
                        }
                    }
                }
            }
            if !matched && s_probe.len() > FTS_SELECTIVE_CAP {
                let mut rows = iter_newest
                    .query(params![scope])
                    .map_err(|e| e.to_string())?;
                while let Some(r) = rows.next().map_err(|e| e.to_string())? {
                    let row_id: String = r.get(0).map_err(|e| e.to_string())?;
                    let payload: Vec<u8> = r.get(1).map_err(|e| e.to_string())?;
                    let msg = self.seal.decode_row(scope, &row_id, &payload)?;
                    if message_matches_search(&msg, &normalized) {
                        hits.insert(scope.clone());
                        break;
                    }
                }
            }
        }
        Ok(link_ids
            .iter()
            .filter(|id| hits.contains(*id))
            .cloned()
            .collect())
    }

    pub fn get_chat_summary(&self, link_id: &str) -> Result<Option<ChatSummary>, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        let l_col = self.seal.link_col(link_id);
        let row = self.read_summary_row(&l_col)?;
        row.map(|r| self.decode_summary(&r)).transpose()
    }

    pub fn get_all_chat_summaries(&self) -> Result<Vec<ChatSummary>, String> {
        self.seal.ensure_unlocked()?;
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT link_id, link_label, message_count, file_count, framed_count, waiting_send_count, card_due_count, undelivered_count, last_message_at, last_said_at, last_peer_at, last_mention_at FROM chat_summaries",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], Self::map_summary_row)
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for r in rows {
            let row = r.map_err(|e| e.to_string())?;
            out.push(self.decode_summary(&row)?);
        }
        out.sort_by(|a, b| a.link_id.cmp(&b.link_id));
        Ok(out)
    }

    pub fn add_message(&mut self, message: &Value) -> Result<bool, String> {
        self.seal.ensure_unlocked()?;
        let (link_id, id) = validate_message(message)?;
        let link_id = link_id.to_string();
        let id = id.to_string();
        self.in_tx(|s| {
            if s.has_message(&link_id, &id)? {
                return Ok(false);
            }
            s.write_batch(std::slice::from_ref(message))?;
            Ok(true)
        })
    }

    pub fn put_messages(&mut self, messages: &[Value]) -> Result<usize, String> {
        self.seal.ensure_unlocked()?;
        if messages.len() > MAX_BATCH_ROWS {
            return Err("Too many messages in one write batch".into());
        }
        if messages.is_empty() {
            return Ok(0);
        }
        for m in messages {
            validate_message(m)?;
        }
        self.in_tx(|s| {
            s.write_batch(messages)?;
            Ok(messages.len())
        })
    }

    pub fn update_delivery(&mut self, update: &DeliveryUpdate) -> Result<bool, String> {
        self.seal.ensure_unlocked()?;
        check_id_part(&update.link_id, "linkId")?;
        check_id_part(&update.id, "message id")?;
        self.in_tx(|s| {
            let Some(mut current) = s.get_message(&update.link_id, &update.id)? else {
                return Ok(false);
            };
            let Some(obj) = current.as_object_mut() else {
                return Ok(false);
            };
            let cur_delivery = obj.get("delivery").and_then(Value::as_str).unwrap_or("");
            if cur_delivery.is_empty() || cur_delivery == "delivered" {
                return Ok(false);
            }
            let cur_error = obj.get("deliveryError").and_then(Value::as_str);
            let same_delivery = cur_delivery == update.delivery;
            let same_error = cur_error == update.delivery_error.as_deref();
            let same_via = update
                .via
                .as_deref()
                .is_none_or(|v| obj.get("via").and_then(Value::as_str) == Some(v));
            let same_resend = !update.has_resend_until
                || match update.resend_until {
                    Some(ts) => obj
                        .get("resendUntil")
                        .and_then(Value::as_f64)
                        .is_some_and(|cur| cur == ts),
                    None => {
                        !obj.contains_key("resendUntil")
                            || obj.get("resendUntil") == Some(&Value::Null)
                    }
                };
            if same_delivery && same_error && same_via && same_resend {
                return Ok(false);
            }
            obj.insert("delivery".into(), Value::String(update.delivery.clone()));
            match &update.delivery_error {
                Some(err) => {
                    obj.insert("deliveryError".into(), Value::String(err.clone()));
                }
                None => {
                    obj.remove("deliveryError");
                }
            }
            if let Some(via) = &update.via {
                obj.insert("via".into(), Value::String(via.clone()));
            }
            if update.has_resend_until {
                match update.resend_until {
                    Some(ts) => {
                        obj.insert("resendUntil".into(), Value::from(ts));
                    }
                    None => {
                        obj.remove("resendUntil");
                    }
                }
            }
            s.write_batch(&[current])?;
            Ok(true)
        })
    }

    pub fn delete_message(&mut self, link_id: &str, message_id: &str) -> Result<(), String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        check_id_part(message_id, "message id")?;
        self.in_tx(|s| {
            let l_col = s.seal.link_col(link_id);
            let i_col = s.seal.id_col(link_id, message_id);
            let found: Option<(i64, Vec<u8>)> = s
                .conn
                .query_row(
                    "SELECT rowid, payload FROM messages WHERE link_id = ?1 AND id = ?2",
                    params![l_col, i_col],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((rowid, payload)) = found else {
                return Ok(());
            };
            let prev = s.seal.decode_row(&l_col, &i_col, &payload)?;
            if !s.seal.sealed && !fts_body_of(&prev).is_empty() {
                s.conn
                    .execute("DELETE FROM messages_fts WHERE rowid = ?1", params![rowid])
                    .map_err(|e| e.to_string())?;
            }
            s.conn
                .execute("DELETE FROM messages WHERE rowid = ?1", params![rowid])
                .map_err(|e| e.to_string())?;
            s.apply_summary_delete(link_id, &l_col, row_flags(&prev))
        })
    }

    pub fn delete_messages_for_link(&mut self, link_id: &str) -> Result<(), String> {
        self.seal.ensure_unlocked()?;
        check_id_part(link_id, "linkId")?;
        let emptied = self.in_tx(|s| {
            let l_col = s.seal.link_col(link_id);
            if !s.seal.sealed {
                s.conn
                    .execute(
                        "DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE link_id = ?1)",
                        params![l_col],
                    )
                    .map_err(|e| e.to_string())?;
            }
            let removed = s
                .conn
                .execute("DELETE FROM messages WHERE link_id = ?1", params![l_col])
                .map_err(|e| e.to_string())?;
            s.conn
                .execute("DELETE FROM chat_summaries WHERE link_id = ?1", params![l_col])
                .map_err(|e| e.to_string())?;
            Ok(removed > 0 && !s.has_any_message()?)
        })?;
        if emptied {
            if !self.seal.sealed {
                let _ = self
                    .conn
                    .execute_batch("INSERT INTO messages_fts(messages_fts) VALUES('optimize');");
            }
            self.scrub()?;
        }
        Ok(())
    }

    pub fn execute_query(&self, query: QueryOp) -> Result<Value, String> {
        match query {
            QueryOp::HasMessage { link_id, id } => {
                serde_json::to_value(self.has_message(&link_id, &id)?).map_err(|e| e.to_string())
            }
            QueryOp::GetMessage { link_id, id } => {
                serde_json::to_value(self.get_message(&link_id, &id)?).map_err(|e| e.to_string())
            }
            QueryOp::GetMessagesById { link_id, ids } => {
                serde_json::to_value(self.get_messages_by_id(&link_id, &ids)?)
                    .map_err(|e| e.to_string())
            }
            QueryOp::GetMessages { link_id } => {
                serde_json::to_value(self.get_messages(&link_id)?).map_err(|e| e.to_string())
            }
            QueryOp::GetAllMessages => {
                serde_json::to_value(self.get_all_messages()?).map_err(|e| e.to_string())
            }
            QueryOp::GetMessagePage {
                link_id,
                limit,
                before,
                after,
            } => serde_json::to_value(self.get_message_page(
                &link_id,
                limit,
                before.as_ref(),
                after.as_ref(),
            )?)
            .map_err(|e| e.to_string()),
            QueryOp::FindByFileId { link_id, file_id } => {
                serde_json::to_value(self.find_by_file_id(&link_id, &file_id)?)
                    .map_err(|e| e.to_string())
            }
            QueryOp::FindByPaymentId {
                link_id,
                payment_id,
                sender,
            } => serde_json::to_value(self.find_by_payment_id(
                &link_id,
                &payment_id,
                sender.as_deref(),
            )?)
            .map_err(|e| e.to_string()),
            QueryOp::FindByWireId { link_id, wire_id } => {
                serde_json::to_value(self.find_by_wire_id(&link_id, &wire_id)?)
                    .map_err(|e| e.to_string())
            }
            QueryOp::FindByReplyTo {
                link_id,
                target_message_id,
            } => serde_json::to_value(self.find_by_reply_to(&link_id, &target_message_id)?)
                .map_err(|e| e.to_string()),
            QueryOp::GetCardMessages => {
                serde_json::to_value(self.get_card_messages()?).map_err(|e| e.to_string())
            }
            QueryOp::GetFileMessages { link_id } => {
                serde_json::to_value(self.get_file_messages(&link_id)?).map_err(|e| e.to_string())
            }
            QueryOp::GetFramedMessages { link_id } => {
                serde_json::to_value(self.get_framed_messages(&link_id)?).map_err(|e| e.to_string())
            }
            QueryOp::GetEscrowBlockMessages { link_id } => {
                serde_json::to_value(self.get_escrow_block_messages(&link_id)?)
                    .map_err(|e| e.to_string())
            }
            QueryOp::GetMessageSummary {
                link_id,
                need_mention,
                skip_id,
                scan_limit,
            } => serde_json::to_value(self.get_message_summary(
                &link_id,
                need_mention,
                skip_id.as_deref(),
                scan_limit,
            )?)
            .map_err(|e| e.to_string()),
            QueryOp::SearchMessages {
                query,
                link_id,
                link_ids,
                limit,
                cursor,
                max_scan,
            } => serde_json::to_value(self.search_messages(
                &query,
                link_id.as_deref(),
                link_ids.as_deref(),
                limit,
                cursor.as_ref(),
                max_scan,
            )?)
            .map_err(|e| e.to_string()),
            QueryOp::SearchChats { link_ids, query } => {
                serde_json::to_value(self.search_chats(&link_ids, &query)?)
                    .map_err(|e| e.to_string())
            }
            QueryOp::GetChatSummary { link_id } => {
                serde_json::to_value(self.get_chat_summary(&link_id)?).map_err(|e| e.to_string())
            }
            QueryOp::GetAllChatSummaries => {
                serde_json::to_value(self.get_all_chat_summaries()?).map_err(|e| e.to_string())
            }
            QueryOp::GetDiskUsage => serde_json::to_value(0u64).map_err(|e| e.to_string()),
        }
    }

    fn in_tx<T, F>(&mut self, work: F) -> Result<T, String>
    where
        F: FnOnce(&mut Self) -> Result<T, String>,
    {
        self.conn
            .execute_batch("BEGIN IMMEDIATE;")
            .map_err(|e| format!("SQLite transaction start failed: {e}"))?;
        match work(self) {
            Ok(out) => {
                self.conn
                    .execute_batch("COMMIT;")
                    .map_err(|e| format!("SQLite commit failed: {e}"))?;
                Ok(out)
            }
            Err(err) => {
                let _ = self.conn.execute_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    fn get_meta_i64(&self, name: &str) -> Result<Option<i64>, String> {
        self.conn
            .query_row(
                "SELECT value FROM meta WHERE name = ?1",
                params![name],
                |r| r.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())
    }

    fn set_meta_i64(&self, name: &str, value: i64) -> Result<(), String> {
        self.conn
            .execute(
                "INSERT OR REPLACE INTO meta (name, value) VALUES (?1, ?2)",
                params![name, value],
            )
            .map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Creates the escrow index's tables and triggers where absent. When one was missing (a store from before them, or
    /// one a tool stripped) or `meta` carries another `ESCROW_BLOCK_INDEX_VERSION`, the index is emptied and every row
    /// queued, so the next `get_escrow_block_messages` reads them all once: only the index is rebuilt, the messages stay.
    fn open_escrow_block_index(&mut self) -> Result<(), String> {
        let present: HashSet<String> = {
            let mut stmt = self
                .conn
                .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%escrow_block%'")
                .map_err(|e| e.to_string())?;
            let names = stmt
                .query_map([], |r| r.get::<_, String>(0))
                .map_err(|e| e.to_string())?;
            names.collect::<Result<_, _>>().map_err(|e| e.to_string())?
        };
        let complete = ESCROW_BLOCK_SCHEMA
            .iter()
            .all(|(name, _)| present.contains(*name));
        if complete
            && self.get_meta_i64(META_ESCROW_BLOCK_INDEX)? == Some(ESCROW_BLOCK_INDEX_VERSION)
        {
            return Ok(());
        }
        self.in_tx(|s| {
            for (_, sql) in ESCROW_BLOCK_SCHEMA {
                s.conn
                    .execute_batch(sql)
                    .map_err(|e| format!("Escrow index setup failed: {e}"))?;
            }
            s.conn
                .execute_batch(
                    "DELETE FROM escrow_block_rows;
                     INSERT OR IGNORE INTO escrow_block_pending (rowid) SELECT rowid FROM messages;",
                )
                .map_err(|e| format!("Escrow index rebuild failed: {e}"))?;
            s.set_meta_i64(META_ESCROW_BLOCK_INDEX, ESCROW_BLOCK_INDEX_VERSION)
        })
    }

    /// Sorts the rows the triggers queued since the last read into `escrow_block_rows`, by `carries_escrow_block`.
    fn index_pending_escrow_blocks(&self) -> Result<(), String> {
        let queued: Option<i64> = self
            .conn
            .query_row("SELECT 1 FROM escrow_block_pending LIMIT 1", [], |r| {
                r.get(0)
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if queued.is_none() {
            return Ok(());
        }
        // Reads take `&self`; the queue is drained in its own transaction on the same connection.
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )
        .map_err(|e| format!("SQLite transaction start failed: {e}"))?;
        {
            let mut rows = tx
                .prepare(
                    "SELECT m.rowid, m.link_id, m.id, m.payload FROM escrow_block_pending p JOIN messages m ON m.rowid = p.rowid",
                )
                .map_err(|e| e.to_string())?;
            let mut keep = tx
                .prepare(
                    "INSERT OR REPLACE INTO escrow_block_rows (rowid, link_id) VALUES (?1, ?2)",
                )
                .map_err(|e| e.to_string())?;
            let mut drop = tx
                .prepare("DELETE FROM escrow_block_rows WHERE rowid = ?1")
                .map_err(|e| e.to_string())?;
            let mut cursor = rows.query([]).map_err(|e| e.to_string())?;
            while let Some(row) = cursor.next().map_err(|e| e.to_string())? {
                let rowid: i64 = row.get(0).map_err(|e| e.to_string())?;
                let l_col: String = row.get(1).map_err(|e| e.to_string())?;
                let i_col: String = row.get(2).map_err(|e| e.to_string())?;
                let payload: Vec<u8> = row.get(3).map_err(|e| e.to_string())?;
                // A row that does not decode stays listed, so its chat's read fails as a whole-chat read would.
                let carries = self
                    .seal
                    .decode_row(&l_col, &i_col, &payload)
                    .map_or(true, |m| carries_escrow_block(&m));
                if carries {
                    keep.execute(params![rowid, l_col])
                } else {
                    drop.execute(params![rowid])
                }
                .map_err(|e| e.to_string())?;
            }
        }
        tx.execute("DELETE FROM escrow_block_pending", [])
            .map_err(|e| e.to_string())?;
        tx.commit()
            .map_err(|e| format!("SQLite commit failed: {e}"))
    }

    fn collect_decoded_link_rows<P: rusqlite::Params>(
        &self,
        stmt: &mut rusqlite::Statement<'_>,
        params: P,
        link_col: &str,
    ) -> Result<Vec<Value>, String> {
        let rows = stmt
            .query_map(params, |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, Vec<u8>>(1)?))
            })
            .map_err(|e| e.to_string())?;
        let mut out = Vec::new();
        for row in rows {
            let (row_id, payload) = row.map_err(|e| e.to_string())?;
            out.push(self.seal.decode_row(link_col, &row_id, &payload)?);
        }
        Ok(out)
    }

    fn map_summary_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<SummaryRow> {
        Ok(SummaryRow {
            link_id: r.get(0)?,
            link_label: r.get(1)?,
            message_count: r.get(2)?,
            file_count: r.get(3)?,
            framed_count: r.get(4)?,
            waiting_send_count: r.get(5)?,
            card_due_count: r.get(6)?,
            undelivered_count: r.get(7)?,
            last_message_at: r.get(8)?,
            last_said_at: r.get(9)?,
            last_peer_at: r.get(10)?,
            last_mention_at: r.get(11)?,
        })
    }

    fn read_summary_row(&self, link_col: &str) -> Result<Option<SummaryRow>, String> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT link_id, link_label, message_count, file_count, framed_count, waiting_send_count, card_due_count, undelivered_count, last_message_at, last_said_at, last_peer_at, last_mention_at FROM chat_summaries WHERE link_id = ?1",
            )
            .map_err(|e| e.to_string())?;
        stmt.query_row(params![link_col], Self::map_summary_row)
            .optional()
            .map_err(|e| e.to_string())
    }

    fn decode_summary(&self, row: &SummaryRow) -> Result<ChatSummary, String> {
        Ok(ChatSummary {
            link_id: self
                .seal
                .decode_summary_label(&row.link_id, &row.link_label)?,
            message_count: row.message_count,
            file_count: row.file_count,
            framed_count: row.framed_count,
            waiting_send_count: row.waiting_send_count,
            card_due_count: row.card_due_count,
            undelivered_count: row.undelivered_count,
            last_message_at: row.last_message_at,
            last_said_at: row.last_said_at,
            last_peer_at: row.last_peer_at,
            last_mention_at: row.last_mention_at,
        })
    }

    fn resolve_search_scopes(
        &self,
        link_id: Option<&str>,
        link_ids: Option<&[String]>,
        cursor: Option<&MessageSearchCursor>,
    ) -> Result<Vec<String>, String> {
        if let Some(single) = link_id {
            check_id_part(single, "linkId")?;
            if cursor.is_some_and(|c| c.link_id != single) {
                return Ok(Vec::new());
            }
            return Ok(vec![single.to_string()]);
        }
        if let Some(explicit) = link_ids {
            let mut unique = Vec::new();
            let mut seen = HashSet::new();
            for id in explicit {
                check_id_part(id, "linkId")?;
                if seen.insert(id.clone()) {
                    unique.push(id.clone());
                }
            }
            let Some(cur) = cursor else {
                return Ok(unique);
            };
            let Some(start) = unique.iter().position(|id| *id == cur.link_id) else {
                return Ok(Vec::new());
            };
            return Ok(unique[start..].to_vec());
        }
        let all: Vec<String> = self
            .get_all_chat_summaries()?
            .into_iter()
            .map(|s| s.link_id)
            .collect();
        Ok(match cursor {
            Some(cur) => all.into_iter().filter(|id| id >= &cur.link_id).collect(),
            None => all,
        })
    }

    fn probe_fts(&self, expr: &str) -> Result<Vec<i64>, String> {
        let sql = format!(
            "SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?1 LIMIT {FTS_PROBE_LIMIT}"
        );
        let mut stmt = self.conn.prepare_cached(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![expr], |r| r.get::<_, i64>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    fn read_candidate_meta(&self, rowids: &[i64]) -> Result<Vec<CandidateMeta>, String> {
        if rowids.is_empty() {
            return Ok(Vec::new());
        }
        let placeholders = std::iter::repeat_n("?", rowids.len())
            .collect::<Vec<_>>()
            .join(", ");
        let sql = format!(
            "SELECT rowid, link_id, sort_ts, id FROM messages WHERE rowid IN ({placeholders})"
        );
        let args = rowids.iter().map(|&id| SqlValue::Integer(id));
        let mut stmt = self.conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(args), |r| {
                Ok(CandidateMeta {
                    rowid: r.get(0)?,
                    link_id: r.get(1)?,
                    sort_ts: r.get(2)?,
                    id: r.get(3)?,
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())
    }

    fn read_candidate_message(&self, meta: &CandidateMeta) -> Result<Value, String> {
        let mut stmt = self
            .conn
            .prepare_cached("SELECT payload FROM messages WHERE rowid = ?1")
            .map_err(|e| e.to_string())?;
        let payload: Vec<u8> = stmt
            .query_row(params![meta.rowid], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        self.seal.decode_row(&meta.link_id, &meta.id, &payload)
    }

    fn inspect_meta_list(
        &self,
        scope_id: &str,
        mut list: Vec<CandidateMeta>,
        bound: Option<&MessageSearchCursor>,
        walk: &mut SearchWalk<'_>,
    ) -> Result<bool, String> {
        list.sort_by(sort_meta_desc);
        for meta in list {
            if let Some(b) = bound {
                if meta.sort_ts > b.timestamp
                    || (meta.sort_ts == b.timestamp && meta.id.as_str() >= b.id.as_str())
                {
                    continue;
                }
            }
            if walk.matches.len() >= walk.limit
                || walk.max_scan.is_some_and(|cap| walk.scanned >= cap)
            {
                walk.stopped = true;
                return Ok(false);
            }
            walk.scanned += 1;
            walk.last_inspected = Some(MessageSearchCursor {
                link_id: scope_id.to_string(),
                timestamp: meta.sort_ts,
                id: meta.id.clone(),
            });
            let msg = self.read_candidate_message(&meta)?;
            if message_matches_search(&msg, walk.normalized) {
                walk.matches.push(msg);
            }
        }
        Ok(true)
    }

    fn search_via_bounded_fts(
        &self,
        normalized: &str,
        scopes: &[String],
        limit: usize,
        cursor: Option<&MessageSearchCursor>,
        max_scan: Option<usize>,
    ) -> Result<MessageSearchPage, String> {
        let phrase = fts_trigram_phrase(normalized);
        let global_probe = self.probe_fts(&format!("body : {phrase}"))?;
        if global_probe.is_empty() {
            return Ok(MessageSearchPage {
                messages: Vec::new(),
                next_cursor: None,
                scanned: 0,
            });
        }

        let mut walk = SearchWalk {
            normalized,
            limit,
            max_scan,
            matches: Vec::new(),
            scanned: 0,
            last_inspected: None,
            stopped: false,
        };

        if global_probe.len() <= FTS_SELECTIVE_CAP {
            let wanted: HashSet<&str> = scopes.iter().map(String::as_str).collect();
            let mut by_scope: HashMap<String, Vec<CandidateMeta>> = HashMap::new();
            for meta in self.read_candidate_meta(&global_probe)? {
                if !wanted.contains(meta.link_id.as_str()) {
                    continue;
                }
                by_scope.entry(meta.link_id.clone()).or_default().push(meta);
            }
            for (at, scope_id) in scopes.iter().enumerate() {
                let bound = cursor.filter(|c| at == 0 && c.link_id == *scope_id);
                let list = by_scope.remove(scope_id).unwrap_or_default();
                if !self.inspect_meta_list(scope_id, list, bound, &mut walk)? {
                    break;
                }
            }
            return Ok(walk.into_page());
        }

        let mut iter_all = self
            .conn
            .prepare_cached(
                "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;
        let mut iter_before = self
            .conn
            .prepare_cached(
                "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 AND (sort_ts, id) < (?2, ?3) ORDER BY sort_ts DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;
        let mut scoped_join = self
            .conn
            .prepare_cached(
                "SELECT m.rowid, m.link_id, m.sort_ts, m.id FROM messages_fts f JOIN messages m ON m.rowid = f.rowid WHERE messages_fts MATCH ?1",
            )
            .map_err(|e| e.to_string())?;

        'outer: for (at, scope_id) in scopes.iter().enumerate() {
            let bound = cursor.filter(|c| at == 0 && c.link_id == *scope_id);
            let expr = format!(
                "scope_tok : \"{}\" AND body : {phrase}",
                fts_scope_token(scope_id)
            );
            let s_probe = self.probe_fts(&expr)?;
            if s_probe.is_empty() {
                continue;
            }
            if s_probe.len() <= FTS_SELECTIVE_CAP {
                let metas: Vec<CandidateMeta> = self
                    .read_candidate_meta(&s_probe)?
                    .into_iter()
                    .filter(|m| m.link_id == *scope_id)
                    .collect();
                if !self.inspect_meta_list(scope_id, metas, bound, &mut walk)? {
                    break;
                }
                continue;
            }

            let mut misses = 0usize;
            let mut switched_to_fts = false;
            {
                let mut rows = match bound {
                    Some(b) => iter_before
                        .query(params![scope_id, b.timestamp, b.id])
                        .map_err(|e| e.to_string())?,
                    None => iter_all
                        .query(params![scope_id])
                        .map_err(|e| e.to_string())?,
                };
                while let Some(r) = rows.next().map_err(|e| e.to_string())? {
                    if walk.matches.len() >= walk.limit
                        || walk.max_scan.is_some_and(|cap| walk.scanned >= cap)
                    {
                        walk.stopped = true;
                        break 'outer;
                    }
                    walk.scanned += 1;
                    let ts: f64 = r.get(0).map_err(|e| e.to_string())?;
                    let id: String = r.get(1).map_err(|e| e.to_string())?;
                    let payload: Vec<u8> = r.get(2).map_err(|e| e.to_string())?;
                    walk.last_inspected = Some(MessageSearchCursor {
                        link_id: scope_id.clone(),
                        timestamp: ts,
                        id: id.clone(),
                    });
                    let msg = self.seal.decode_row(scope_id, &id, &payload)?;
                    if message_matches_search(&msg, walk.normalized) {
                        walk.matches.push(msg);
                        misses = 0;
                    } else {
                        // With a `max_scan` too: the rows the index names after the switch count toward it, and a
                        // word found only far back is not walked to 512 rows a call (the chat list's search).
                        misses += 1;
                        if misses >= FTS_SELECTIVE_CAP {
                            switched_to_fts = true;
                            break;
                        }
                    }
                }
            }

            if switched_to_fts {
                let rows = scoped_join
                    .query_map(params![expr], |r| {
                        Ok(CandidateMeta {
                            rowid: r.get(0)?,
                            link_id: r.get(1)?,
                            sort_ts: r.get(2)?,
                            id: r.get(3)?,
                        })
                    })
                    .map_err(|e| e.to_string())?;
                let metas: Vec<CandidateMeta> = rows
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
                    .into_iter()
                    .filter(|m| m.link_id == *scope_id)
                    .collect();
                let resume = walk.last_inspected.clone();
                if !self.inspect_meta_list(scope_id, metas, resume.as_ref(), &mut walk)? {
                    break 'outer;
                }
            }
        }

        Ok(walk.into_page())
    }

    fn search_via_scan(
        &self,
        normalized: &str,
        scopes: &[String],
        limit: usize,
        cursor: Option<&MessageSearchCursor>,
        max_scan: Option<usize>,
    ) -> Result<MessageSearchPage, String> {
        let mut matches: Vec<Value> = Vec::new();
        let mut scanned = 0usize;
        let mut last_inspected: Option<MessageSearchCursor> = None;
        let mut stopped = false;

        if !self.seal.sealed {
            let mut iter_all = self
                .conn
                .prepare_cached(
                    "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts DESC, id DESC",
                )
                .map_err(|e| e.to_string())?;
            let mut iter_before = self
                .conn
                .prepare_cached(
                    "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 AND (sort_ts, id) < (?2, ?3) ORDER BY sort_ts DESC, id DESC",
                )
                .map_err(|e| e.to_string())?;
            'outer_unsealed: for (at, scope_id) in scopes.iter().enumerate() {
                let bound = cursor.filter(|c| at == 0 && c.link_id == *scope_id);
                let mut rows = match bound {
                    Some(b) => iter_before
                        .query(params![scope_id, b.timestamp, b.id])
                        .map_err(|e| e.to_string())?,
                    None => iter_all
                        .query(params![scope_id])
                        .map_err(|e| e.to_string())?,
                };
                while let Some(r) = rows.next().map_err(|e| e.to_string())? {
                    if matches.len() >= limit || max_scan.is_some_and(|cap| scanned >= cap) {
                        stopped = true;
                        break 'outer_unsealed;
                    }
                    scanned += 1;
                    let ts: f64 = r.get(0).map_err(|e| e.to_string())?;
                    let id: String = r.get(1).map_err(|e| e.to_string())?;
                    let payload: Vec<u8> = r.get(2).map_err(|e| e.to_string())?;
                    last_inspected = Some(MessageSearchCursor {
                        link_id: scope_id.clone(),
                        timestamp: ts,
                        id: id.clone(),
                    });
                    let msg = self.seal.decode_row(scope_id, &id, &payload)?;
                    if message_matches_search(&msg, normalized) {
                        matches.push(msg);
                    }
                }
            }
            return Ok(MessageSearchPage {
                messages: matches,
                next_cursor: if stopped { last_inspected } else { None },
                scanned,
            });
        }

        let step = max_scan.map_or(64, |cap| cap.saturating_add(1).clamp(1, 64));
        'outer_sealed: for (at, scope_id) in scopes.iter().enumerate() {
            let mut before = cursor
                .filter(|c| at == 0 && c.link_id == *scope_id)
                .map(|c| MessageCursor {
                    timestamp: c.timestamp,
                    id: Some(c.id.clone()),
                });
            loop {
                let page = self.get_message_page(scope_id, step, before.as_ref(), None)?;
                if page.messages.is_empty() {
                    break;
                }
                for row in page.messages.iter().rev() {
                    if matches.len() >= limit || max_scan.is_some_and(|cap| scanned >= cap) {
                        stopped = true;
                        break 'outer_sealed;
                    }
                    scanned += 1;
                    last_inspected = Some(MessageSearchCursor {
                        link_id: scope_id.clone(),
                        timestamp: msg_timestamp(row),
                        id: msg_id(row).to_string(),
                    });
                    if message_matches_search(row, normalized) {
                        matches.push(row.clone());
                    }
                }
                if !page.more {
                    break;
                }
                let oldest = &page.messages[0];
                before = Some(MessageCursor {
                    timestamp: msg_timestamp(oldest),
                    id: Some(msg_id(oldest).to_string()),
                });
            }
        }
        Ok(MessageSearchPage {
            messages: matches,
            next_cursor: if stopped { last_inspected } else { None },
            scanned,
        })
    }

    fn write_batch(&mut self, messages: &[Value]) -> Result<(), String> {
        let mut dedup_order: Vec<String> = Vec::with_capacity(messages.len());
        let mut dedup_map: HashMap<String, &Value> = HashMap::with_capacity(messages.len());
        let mut total_bytes = 0usize;
        for m in messages {
            let (link_id, id) = validate_message(m)?;
            let key = format!("{}:{link_id}:{id}", link_id.len());
            if !dedup_map.contains_key(&key) {
                dedup_order.push(key.clone());
            }
            dedup_map.insert(key, m);
        }

        let mut summaries: BTreeMap<String, SummaryAcc> = BTreeMap::new();
        // The batch's FTS writes run after all of its `messages` writes. A write that fires the `escrow_block_*`
        // triggers opens a statement journal, whose savepoint makes FTS5 flush its pending terms into a new segment:
        // interleaved, that is one segment per row and an automerge every few rows. In order, a batch flushes once.
        // `(rowid, scope token, body)`; a `None` body deletes the row's terms.
        let mut fts_writes: Vec<(i64, String, Option<String>)> = Vec::new();
        for key in dedup_order {
            let message = dedup_map[&key];
            let obj = message.as_object().expect("validated");
            let link_id = obj
                .get("linkId")
                .and_then(Value::as_str)
                .expect("validated");
            let id = obj.get("id").and_then(Value::as_str).expect("validated");
            let l_col = self.seal.link_col(link_id);
            let s_col = self.seal.scope_col(link_id);
            let i_col = self.seal.id_col(link_id, id);
            let flags = row_flags(message);
            let sender_col = if self.seal.sealed {
                None
            } else {
                obj.get("sender")
                    .and_then(Value::as_str)
                    .map(str::to_string)
            };
            let file_col = self.seal.opt_tag(
                &format!("file:{link_id}"),
                obj.get("file")
                    .and_then(Value::as_object)
                    .and_then(|f| f.get("id"))
                    .and_then(Value::as_str),
            );
            let pay_col = self.seal.opt_tag(
                &format!("pay:{link_id}"),
                obj.get("paymentId").and_then(Value::as_str),
            );
            let wire_col = self.seal.opt_tag(
                &format!("wire:{link_id}"),
                obj.get("wireId").and_then(Value::as_str),
            );
            let reply_obj = obj.get("replyTo").and_then(Value::as_object);
            let reply_col = self.seal.opt_tag(
                &format!("reply:{link_id}"),
                reply_obj
                    .and_then(|r| r.get("messageId"))
                    .and_then(Value::as_str),
            );
            let reply_ref_col = self.seal.opt_tag(
                &format!("replyRef:{link_id}"),
                reply_obj.and_then(|r| r.get("id")).and_then(Value::as_str),
            );
            let card_col = self.seal.opt_tag(
                "cardKind",
                obj.get("card")
                    .and_then(Value::as_object)
                    .and_then(|c| c.get("kind"))
                    .and_then(Value::as_str),
            );
            let frame_col = self.seal.opt_tag(
                &format!("frame:{link_id}"),
                obj.get("frame")
                    .and_then(Value::as_object)
                    .and_then(|f| f.get("t"))
                    .and_then(Value::as_str),
            );
            let payload = self.seal.encode_row(&l_col, &i_col, message)?;
            total_bytes = total_bytes.saturating_add(payload.len());
            if total_bytes > MAX_BATCH_BYTES {
                return Err("Message write batch exceeds maximum byte budget".into());
            }

            let acc = summaries
                .entry(l_col.clone())
                .or_insert_with(|| SummaryAcc {
                    link_id: link_id.to_string(),
                    link_col: l_col.clone(),
                    ..SummaryAcc::default()
                });

            let existing: Option<(i64, Vec<u8>)> = {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT rowid, payload FROM messages WHERE link_id = ?1 AND id = ?2",
                    )
                    .map_err(|e| e.to_string())?;
                stmt.query_row(params![l_col, i_col], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()
                    .map_err(|e| e.to_string())?
            };

            if let Some((rowid, prev_payload)) = existing {
                let prev = self.seal.decode_row(&l_col, &i_col, &prev_payload)?;
                let prev_flags = row_flags(&prev);
                {
                    let mut stmt = self
                        .conn
                        .prepare_cached(
                            "UPDATE messages SET scope_id = ?1, sort_ts = ?2, sender = ?3, file_id = ?4, payment_id = ?5, wire_id = ?6, reply_to = ?7, reply_ref = ?8, card_kind = ?9, frame_t = ?10, waiting_send = ?11, card_due = ?12, payload = ?13 WHERE rowid = ?14",
                        )
                        .map_err(|e| e.to_string())?;
                    stmt.execute(params![
                        s_col,
                        flags.ts,
                        sender_col,
                        file_col,
                        pay_col,
                        wire_col,
                        reply_col,
                        reply_ref_col,
                        card_col,
                        frame_col,
                        flags.waiting_send,
                        flags.card_due,
                        payload,
                        rowid
                    ])
                    .map_err(|e| e.to_string())?;
                }
                if !self.seal.sealed {
                    let prev_body = fts_body_of(&prev);
                    let next_body = fts_body_of(message);
                    if prev_body != next_body {
                        if !prev_body.is_empty() {
                            fts_writes.push((rowid, String::new(), None));
                        }
                        if !next_body.is_empty() {
                            fts_writes.push((rowid, fts_scope_token(link_id), Some(next_body)));
                        }
                    }
                }
                acc.d_file += flags.has_file - prev_flags.has_file;
                acc.d_frame += flags.has_frame - prev_flags.has_frame;
                acc.d_waiting += flags.waiting_send - prev_flags.waiting_send;
                acc.d_card_due += flags.card_due - prev_flags.card_due;
                acc.d_undelivered += flags.undelivered - prev_flags.undelivered;
                acc.recompute.message |= flags.ts < prev_flags.ts;
                acc.recompute.said |= flags.said_at < prev_flags.said_at;
                acc.recompute.peer |= flags.peer_at < prev_flags.peer_at;
                acc.recompute.mention |= flags.mention_at < prev_flags.mention_at;
            } else {
                let rowid = {
                    let mut stmt = self
                        .conn
                        .prepare_cached(
                            "INSERT INTO messages (link_id, scope_id, id, sort_ts, sender, file_id, payment_id, wire_id, reply_to, reply_ref, card_kind, frame_t, waiting_send, card_due, payload) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
                        )
                        .map_err(|e| e.to_string())?;
                    stmt.execute(params![
                        l_col,
                        s_col,
                        i_col,
                        flags.ts,
                        sender_col,
                        file_col,
                        pay_col,
                        wire_col,
                        reply_col,
                        reply_ref_col,
                        card_col,
                        frame_col,
                        flags.waiting_send,
                        flags.card_due,
                        payload
                    ])
                    .map_err(|e| e.to_string())?;
                    self.conn.last_insert_rowid()
                };
                if !self.seal.sealed {
                    let body = fts_body_of(message);
                    if !body.is_empty() {
                        fts_writes.push((rowid, fts_scope_token(link_id), Some(body)));
                    }
                }
                acc.d_count += 1;
                acc.d_file += flags.has_file;
                acc.d_frame += flags.has_frame;
                acc.d_waiting += flags.waiting_send;
                acc.d_card_due += flags.card_due;
                acc.d_undelivered += flags.undelivered;
            }
            if flags.ts > acc.max_message_at {
                acc.max_message_at = flags.ts;
            }
            if flags.said_at > acc.max_said_at {
                acc.max_said_at = flags.said_at;
            }
            if flags.peer_at > acc.max_peer_at {
                acc.max_peer_at = flags.peer_at;
            }
            if flags.mention_at > acc.max_mention_at {
                acc.max_mention_at = flags.mention_at;
            }
        }
        for (rowid, scope_tok, body) in fts_writes {
            if let Some(body) = body {
                let mut ins = self
                    .conn
                    .prepare_cached(
                        "INSERT INTO messages_fts (rowid, scope_tok, body) VALUES (?1, ?2, ?3)",
                    )
                    .map_err(|e| e.to_string())?;
                ins.execute(params![rowid, scope_tok, body])
                    .map_err(|e| e.to_string())?;
            } else {
                let mut del = self
                    .conn
                    .prepare_cached("DELETE FROM messages_fts WHERE rowid = ?1")
                    .map_err(|e| e.to_string())?;
                del.execute(params![rowid]).map_err(|e| e.to_string())?;
            }
        }

        for acc in summaries.into_values() {
            self.flush_summary_acc(&acc)?;
        }
        Ok(())
    }

    fn flush_summary_acc(&self, acc: &SummaryAcc) -> Result<(), String> {
        let cur = self.read_summary_row(&acc.link_col)?;
        let Some(cur) = cur else {
            let (last_msg, last_said, last_peer, last_mention) =
                self.summary_timestamps(acc, (0.0, 0.0, 0.0, 0.0))?;
            let label = self
                .seal
                .encode_summary_label(&acc.link_col, &acc.link_id)?;
            let mut stmt = self
                .conn
                .prepare_cached(
                    "INSERT INTO chat_summaries (link_id, link_label, message_count, file_count, framed_count, waiting_send_count, card_due_count, undelivered_count, last_message_at, last_said_at, last_peer_at, last_mention_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                )
                .map_err(|e| e.to_string())?;
            stmt.execute(params![
                acc.link_col,
                label,
                acc.d_count,
                acc.d_file,
                acc.d_frame,
                acc.d_waiting,
                acc.d_card_due,
                acc.d_undelivered,
                last_msg,
                last_said,
                last_peer,
                last_mention
            ])
            .map_err(|e| e.to_string())?;
            return Ok(());
        };

        let next_count = cur.message_count + acc.d_count;
        if next_count <= 0 {
            let mut stmt = self
                .conn
                .prepare_cached("DELETE FROM chat_summaries WHERE link_id = ?1")
                .map_err(|e| e.to_string())?;
            stmt.execute(params![acc.link_col])
                .map_err(|e| e.to_string())?;
            return Ok(());
        }
        let (last_msg, last_said, last_peer, last_mention) = self.summary_timestamps(
            acc,
            (
                cur.last_message_at,
                cur.last_said_at,
                cur.last_peer_at,
                cur.last_mention_at,
            ),
        )?;
        let mut stmt = self
            .conn
            .prepare_cached(
                "UPDATE chat_summaries SET message_count = ?1, file_count = ?2, framed_count = ?3, waiting_send_count = ?4, card_due_count = ?5, undelivered_count = ?6, last_message_at = ?7, last_said_at = ?8, last_peer_at = ?9, last_mention_at = ?10 WHERE link_id = ?11",
            )
            .map_err(|e| e.to_string())?;
        stmt.execute(params![
            next_count,
            (cur.file_count + acc.d_file).max(0),
            (cur.framed_count + acc.d_frame).max(0),
            (cur.waiting_send_count + acc.d_waiting).max(0),
            (cur.card_due_count + acc.d_card_due).max(0),
            (cur.undelivered_count + acc.d_undelivered).max(0),
            last_msg,
            last_said,
            last_peer,
            last_mention,
            acc.link_col
        ])
        .map_err(|e| e.to_string())?;
        Ok(())
    }

    fn apply_summary_delete(
        &self,
        link_id: &str,
        link_col: &str,
        prev: RowFlags,
    ) -> Result<(), String> {
        let Some(cur) = self.read_summary_row(link_col)? else {
            return Ok(());
        };
        if cur.message_count <= 1 {
            let mut stmt = self
                .conn
                .prepare_cached("DELETE FROM chat_summaries WHERE link_id = ?1")
                .map_err(|e| e.to_string())?;
            stmt.execute(params![link_col]).map_err(|e| e.to_string())?;
            return Ok(());
        }
        let recompute = SummaryRecompute {
            message: prev.ts >= cur.last_message_at,
            said: prev.said_at > 0.0 && prev.said_at >= cur.last_said_at,
            peer: prev.peer_at > 0.0 && prev.peer_at >= cur.last_peer_at,
            mention: prev.mention_at > 0.0 && prev.mention_at >= cur.last_mention_at,
        };
        self.flush_summary_acc(&SummaryAcc {
            link_id: link_id.to_string(),
            link_col: link_col.to_string(),
            d_count: -1,
            d_file: -prev.has_file,
            d_frame: -prev.has_frame,
            d_waiting: -prev.waiting_send,
            d_card_due: -prev.card_due,
            d_undelivered: -prev.undelivered,
            recompute,
            ..SummaryAcc::default()
        })
    }

    /// The summary's timestamps after `acc`: those that may have dropped read back from the rows, the others the
    /// newer of `cur` (the stored summary's, zeros for a new one) and the batch's.
    fn summary_timestamps(
        &self,
        acc: &SummaryAcc,
        cur: (f64, f64, f64, f64),
    ) -> Result<(f64, f64, f64, f64), String> {
        let need = acc.recompute;
        let scanned = if need.any() {
            self.scan_summary_timestamps(&acc.link_col, need)?
        } else {
            (0.0, 0.0, 0.0, 0.0)
        };
        Ok((
            if need.message {
                scanned.0
            } else {
                cur.0.max(acc.max_message_at)
            },
            if need.said {
                scanned.1
            } else {
                cur.1.max(acc.max_said_at)
            },
            if need.peer {
                scanned.2
            } else {
                cur.2.max(acc.max_peer_at)
            },
            if need.mention {
                scanned.3
            } else {
                cur.3.max(acc.max_mention_at)
            },
        ))
    }

    /// Reads the chat's rows newest first until each timestamp `need` names is found (or the rows run out); the
    /// others come back as 0.
    fn scan_summary_timestamps(
        &self,
        link_col: &str,
        need: SummaryRecompute,
    ) -> Result<(f64, f64, f64, f64), String> {
        let mut last_msg: Option<f64> = None;
        let mut last_said: Option<f64> = None;
        let mut last_peer: Option<f64> = None;
        let mut last_mention: Option<f64> = None;
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts DESC, id DESC",
            )
            .map_err(|e| e.to_string())?;
        let mut rows = stmt.query(params![link_col]).map_err(|e| e.to_string())?;
        while let Some(r) = rows.next().map_err(|e| e.to_string())? {
            let id: String = r.get(0).map_err(|e| e.to_string())?;
            let payload: Vec<u8> = r.get(1).map_err(|e| e.to_string())?;
            let f = row_flags(&self.seal.decode_row(link_col, &id, &payload)?);
            if last_msg.is_none() {
                last_msg = Some(f.ts);
            }
            if f.said_at > 0.0 && last_said.is_none() {
                last_said = Some(f.said_at);
            }
            if f.peer_at > 0.0 && last_peer.is_none() {
                last_peer = Some(f.peer_at);
            }
            if f.mention_at > 0.0 && last_mention.is_none() {
                last_mention = Some(f.mention_at);
            }
            if (!need.message || last_msg.is_some())
                && (!need.said || last_said.is_some())
                && (!need.peer || last_peer.is_some())
                && (!need.mention || last_mention.is_some())
            {
                break;
            }
        }
        Ok((
            last_msg.unwrap_or(0.0),
            last_said.unwrap_or(0.0),
            last_peer.unwrap_or(0.0),
            last_mention.unwrap_or(0.0),
        ))
    }

    /// A page whose ties at one `sort_ts` are ordered here (UTF-16), as sealed id tags and non-ASCII ids need.
    fn sealed_message_page(
        &self,
        link_col: &str,
        limit: usize,
        before: Option<&MessageCursor>,
    ) -> Result<MessagePage, String> {
        let mut collected: Vec<Value> = Vec::new();
        if let Some(MessageCursor {
            timestamp,
            id: Some(before_id),
        }) = before
        {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT id, payload FROM messages WHERE link_id = ?1 AND sort_ts = ?2",
                )
                .map_err(|e| e.to_string())?;
            let mut ties: Vec<Value> = self
                .collect_decoded_link_rows(&mut stmt, params![link_col, timestamp], link_col)?
                .into_iter()
                .filter(|m| cmp_ids(msg_id(m), before_id).is_lt())
                .collect();
            ties.sort_by(sort_messages_desc);
            collected.extend(ties);
            if collected.len() > limit {
                let mut messages: Vec<Value> = collected.into_iter().take(limit).collect();
                messages.reverse();
                return Ok(MessagePage {
                    messages,
                    more: true,
                });
            }
        }

        let need = (limit + 1 - collected.len()) as i64;
        let below: Vec<(f64, String, Vec<u8>)> = match before {
            None => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 ORDER BY sort_ts DESC LIMIT ?2",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![link_col, need], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
            Some(b) => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 AND sort_ts < ?2 ORDER BY sort_ts DESC LIMIT ?3",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![link_col, b.timestamp, need], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
        };

        if below.is_empty() {
            let mut messages: Vec<Value> = collected.into_iter().take(limit).collect();
            messages.reverse();
            return Ok(MessagePage {
                messages,
                more: false,
            });
        }
        let cut_ts = below.last().unwrap().0;
        let mut above_cut = Vec::new();
        for (ts, id, payload) in below {
            if ts > cut_ts {
                above_cut.push(self.seal.decode_row(link_col, &id, &payload)?);
            }
        }
        above_cut.sort_by(sort_messages_desc);

        let mut at_cut = {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT id, payload FROM messages WHERE link_id = ?1 AND sort_ts = ?2",
                )
                .map_err(|e| e.to_string())?;
            self.collect_decoded_link_rows(&mut stmt, params![link_col, cut_ts], link_col)?
        };
        at_cut.sort_by(sort_messages_desc);

        collected.extend(above_cut);
        collected.extend(at_cut);
        let has_older = {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT 1 FROM messages WHERE link_id = ?1 AND sort_ts < ?2 LIMIT 1",
                )
                .map_err(|e| e.to_string())?;
            stmt.query_row(params![link_col, cut_ts], |_| Ok(()))
                .optional()
                .map_err(|e| e.to_string())?
                .is_some()
        };
        let more = collected.len() > limit || has_older;
        let mut messages: Vec<Value> = collected.into_iter().take(limit).collect();
        messages.reverse();
        Ok(MessagePage { messages, more })
    }

    fn sealed_message_page_after(
        &self,
        link_col: &str,
        limit: usize,
        after: &MessageCursor,
        before: Option<&MessageCursor>,
    ) -> Result<MessagePage, String> {
        let within_before = |m: &Value| -> bool {
            let Some(b) = before else { return true };
            let ts = msg_timestamp(m);
            match &b.id {
                None => ts < b.timestamp,
                Some(bid) => {
                    ts < b.timestamp || (ts == b.timestamp && cmp_ids(msg_id(m), bid).is_lt())
                }
            }
        };

        let mut collected: Vec<Value> = Vec::new();
        if let Some(after_id) = &after.id {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT id, payload FROM messages WHERE link_id = ?1 AND sort_ts = ?2",
                )
                .map_err(|e| e.to_string())?;
            let mut ties: Vec<Value> = self
                .collect_decoded_link_rows(&mut stmt, params![link_col, after.timestamp], link_col)?
                .into_iter()
                .filter(|m| cmp_ids(msg_id(m), after_id).is_gt() && within_before(m))
                .collect();
            ties.sort_by(sort_messages_asc);
            collected.extend(ties);
            if collected.len() > limit {
                collected.truncate(limit);
                return Ok(MessagePage {
                    messages: collected,
                    more: true,
                });
            }
        }

        let need = (limit + 1 - collected.len()) as i64;
        let below_rows: Vec<(f64, String, Vec<u8>)> = match before {
            None => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 AND sort_ts > ?2 ORDER BY sort_ts ASC LIMIT ?3",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![link_col, after.timestamp, need], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
            Some(MessageCursor {
                timestamp: bts,
                id: None,
            }) => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 AND sort_ts > ?2 AND sort_ts < ?3 ORDER BY sort_ts ASC LIMIT ?4",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![link_col, after.timestamp, bts, need], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
            Some(MessageCursor {
                timestamp: bts,
                id: Some(_),
            }) => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT sort_ts, id, payload FROM messages WHERE link_id = ?1 AND sort_ts > ?2 AND sort_ts <= ?3 ORDER BY sort_ts ASC LIMIT ?4",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![link_col, after.timestamp, bts, need], |r| {
                        Ok((r.get(0)?, r.get(1)?, r.get(2)?))
                    })
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            }
        };

        if below_rows.is_empty() {
            collected.truncate(limit);
            return Ok(MessagePage {
                messages: collected,
                more: false,
            });
        }
        let cut_ts = below_rows.last().unwrap().0;
        let mut before_cut = Vec::new();
        for (ts, id, payload) in below_rows {
            if ts < cut_ts {
                before_cut.push(self.seal.decode_row(link_col, &id, &payload)?);
            }
        }
        before_cut.sort_by(sort_messages_asc);

        let mut at_cut: Vec<Value> = {
            let mut stmt = self
                .conn
                .prepare_cached(
                    "SELECT id, payload FROM messages WHERE link_id = ?1 AND sort_ts = ?2",
                )
                .map_err(|e| e.to_string())?;
            self.collect_decoded_link_rows(&mut stmt, params![link_col, cut_ts], link_col)?
                .into_iter()
                .filter(within_before)
                .collect()
        };
        at_cut.sort_by(sort_messages_asc);

        collected.extend(before_cut);
        collected.extend(at_cut);

        let has_more_above = match before {
            None => {
                let mut stmt = self
                    .conn
                    .prepare_cached(
                        "SELECT 1 FROM messages WHERE link_id = ?1 AND sort_ts > ?2 LIMIT 1",
                    )
                    .map_err(|e| e.to_string())?;
                stmt.query_row(params![link_col, cut_ts], |_| Ok(()))
                    .optional()
                    .map_err(|e| e.to_string())?
                    .is_some()
            }
            Some(b) => {
                let strictly_between = {
                    let mut stmt = self
                        .conn
                        .prepare_cached(
                            "SELECT 1 FROM messages WHERE link_id = ?1 AND sort_ts > ?2 AND sort_ts < ?3 LIMIT 1",
                        )
                        .map_err(|e| e.to_string())?;
                    stmt.query_row(params![link_col, cut_ts, b.timestamp], |_| Ok(()))
                        .optional()
                        .map_err(|e| e.to_string())?
                        .is_some()
                };
                strictly_between
                    || (b.id.is_some()
                        && cut_ts < b.timestamp
                        && {
                            let mut stmt = self
                            .conn
                            .prepare_cached(
                                "SELECT id, payload FROM messages WHERE link_id = ?1 AND sort_ts = ?2",
                            )
                            .map_err(|e| e.to_string())?;
                            self.collect_decoded_link_rows(
                                &mut stmt,
                                params![link_col, b.timestamp],
                                link_col,
                            )?
                            .iter()
                            .any(within_before)
                        })
            }
        };

        let more = collected.len() > limit || has_more_above;
        collected.truncate(limit);
        Ok(MessagePage {
            messages: collected,
            more,
        })
    }
}

fn peek_existing_sealed(path: &Path) -> Result<Option<bool>, String> {
    if !path.exists() {
        return Ok(None);
    }
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let has_meta: Option<i64> = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if has_meta.is_none() {
        return Ok(None);
    }
    let val: Option<i64> = conn
        .query_row("SELECT value FROM meta WHERE name = 'sealed'", [], |r| {
            r.get(0)
        })
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(val.map(|v| v == 1))
}

/// Atomically migrates an existing unsealed `messages.sqlite` into a sealed `messages.sqlite` under `raw_key`,
/// leaving `messages_fts` empty and removing unencrypted WAL/SHM sidecars.
pub fn reseal_store_file(path: &Path, raw_key: &[u8; SEAL_KEY_BYTES]) -> Result<(), String> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let parent = path
        .parent()
        .ok_or_else(|| "Invalid SQLite store path".to_string())?;
    let temp_path = parent.join(format!(
        "messages.sqlite.reseal-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    let clean_temp = |p: &Path| {
        if let Some(name) = p.file_name().and_then(|n| n.to_str()) {
            let dir = p.parent().unwrap_or_else(|| Path::new("."));
            for suffix in ["", "-wal", "-shm"] {
                let _ = fs::remove_file(dir.join(format!("{name}{suffix}")));
            }
        }
    };
    clean_temp(&temp_path);

    let result = (|| -> Result<(), String> {
        let unsealed = SqliteMessageStore::open(path, SqliteStoreOptions::default())?;
        let migrated = unsealed.is_migrated_from_legacy()?;
        let summaries = unsealed.get_all_chat_summaries()?;
        let mut sealed_target = SqliteMessageStore::open(
            &temp_path,
            SqliteStoreOptions {
                sealed: true,
                key: Some(*raw_key),
                busy_timeout_ms: None,
            },
        )?;
        for summary in summaries {
            let rows = unsealed.get_messages(&summary.link_id)?;
            for chunk in rows.chunks(MAX_BATCH_ROWS) {
                sealed_target.put_messages(chunk)?;
            }
        }
        if migrated {
            sealed_target.mark_migrated_from_legacy()?;
        }
        sealed_target.scrub()?;
        drop(sealed_target);
        drop(unsealed);

        if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
            for suffix in ["-wal", "-shm"] {
                let _ = fs::remove_file(parent.join(format!("{name}{suffix}")));
            }
        }
        fs::rename(&temp_path, path)
            .map_err(|e| format!("Failed to replace message store: {e}"))?;
        clean_temp(&temp_path);
        tighten_file_modes(path);
        Ok(())
    })();

    if result.is_err() {
        clean_temp(&temp_path);
    }
    result
}

fn decode_key_b64(key_b64: &str) -> Result<[u8; SEAL_KEY_BYTES], String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(key_b64)
        .map_err(|_| "Invalid profile key encoding".to_string())?;
    bytes
        .try_into()
        .map_err(|_| format!("Sealed SQLite message store requires a {SEAL_KEY_BYTES}-byte key"))
}

#[derive(Clone)]
pub struct MessageStoreManager {
    base: PathBuf,
    stores: Arc<Mutex<HashMap<String, Arc<Mutex<SqliteMessageStore>>>>>,
}

impl Default for MessageStoreManager {
    fn default() -> Self {
        Self::new(std::env::temp_dir().join(format!("ghostly-msg-default-{}", std::process::id())))
    }
}

impl MessageStoreManager {
    pub fn new(base: PathBuf) -> Self {
        Self {
            base,
            stores: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn keep_private(&self) {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if self.base.is_dir() {
                let _ = fs::set_permissions(&self.base, fs::Permissions::from_mode(0o700));
            }
        }
    }

    pub fn close_all(&self) {
        let drained: Vec<Arc<Mutex<SqliteMessageStore>>> = {
            let mut map = self.stores.lock().unwrap_or_else(|e| e.into_inner());
            map.drain().map(|(_, v)| v).collect()
        };
        for handle in drained {
            if let Ok(mut store) = handle.lock() {
                store.lock();
                let _ = store.sync();
            }
        }
    }

    pub fn close_space(&self, space: &str) -> Result<(), String> {
        check_space(space)?;
        let removed = {
            let mut map = self.stores.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(space)
        };
        if let Some(handle) = removed {
            let mut store = handle.lock().unwrap_or_else(|e| e.into_inner());
            store.lock();
            let _ = store.sync();
        }
        Ok(())
    }

    pub fn drop_space(&self, space: &str) -> Result<(), String> {
        let path = db_path_for(&self.base, space)?;
        self.close_space(space)?;
        if let Some(dir) = path.parent() {
            match fs::remove_dir_all(dir) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Could not remove profile message store: {e}")),
            }
        }
        Ok(())
    }

    pub fn open_space(
        &self,
        space: &str,
        sealed: Option<bool>,
        key_b64: Option<&str>,
        reseal: bool,
        lock: bool,
        mark_migrated: bool,
    ) -> Result<OpenStoreResult, String> {
        let path = db_path_for(&self.base, space)?;
        let mut decoded_key = key_b64.map(decode_key_b64).transpose()?;
        let result = (|| -> Result<OpenStoreResult, String> {
            if reseal {
                let key = decoded_key
                    .as_ref()
                    .ok_or_else(|| "Resealing requires a 32-byte profile key".to_string())?;
                self.close_space(space)?;
                if peek_existing_sealed(&path)? == Some(false) {
                    reseal_store_file(&path, key)?;
                }
            }

            let want_sealed = match sealed {
                Some(flag) => flag,
                None => peek_existing_sealed(&path)?.unwrap_or(decoded_key.is_some()),
            };

            let handle = self.get_or_open(space, &path, want_sealed)?;
            let mut store = handle.lock().unwrap_or_else(|e| e.into_inner());
            if store.sealed() != want_sealed {
                drop(store);
                self.close_space(space)?;
                let reopened = self.get_or_open(space, &path, want_sealed)?;
                let mut reopened_guard = reopened.lock().unwrap_or_else(|e| e.into_inner());
                return Self::finish_open(
                    &mut reopened_guard,
                    decoded_key.as_ref(),
                    lock,
                    mark_migrated,
                );
            }
            Self::finish_open(&mut store, decoded_key.as_ref(), lock, mark_migrated)
        })();
        if let Some(ref mut k) = decoded_key {
            k.fill(0);
        }
        result
    }

    fn finish_open(
        store: &mut SqliteMessageStore,
        key: Option<&[u8; SEAL_KEY_BYTES]>,
        lock: bool,
        mark_migrated: bool,
    ) -> Result<OpenStoreResult, String> {
        if let Some(k) = key {
            store.unlock(k)?;
        }
        if mark_migrated {
            store.mark_migrated_from_legacy()?;
            store.sync()?;
        }
        if lock {
            store.lock();
        }
        Ok(OpenStoreResult {
            migrated_from_legacy: store.is_migrated_from_legacy()?,
            sealed: store.sealed(),
            locked: store.locked(),
            message_count: store.raw_message_count()?,
        })
    }

    fn get_or_open(
        &self,
        space: &str,
        path: &Path,
        sealed: bool,
    ) -> Result<Arc<Mutex<SqliteMessageStore>>, String> {
        let mut map = self.stores.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(existing) = map.get(space) {
            return Ok(existing.clone());
        }
        let opened = SqliteMessageStore::open(
            path,
            SqliteStoreOptions {
                sealed,
                key: None,
                busy_timeout_ms: None,
            },
        )?;
        let handle = Arc::new(Mutex::new(opened));
        map.insert(space.to_string(), handle.clone());
        Ok(handle)
    }

    fn with_open_or_default<T, F>(&self, space: &str, work: F) -> Result<T, String>
    where
        F: FnOnce(&mut SqliteMessageStore) -> Result<T, String>,
    {
        let path = db_path_for(&self.base, space)?;
        let handle = {
            let map = self.stores.lock().unwrap_or_else(|e| e.into_inner());
            map.get(space).cloned()
        };
        let handle = match handle {
            Some(h) => h,
            None => {
                let sealed = peek_existing_sealed(&path)?.unwrap_or(false);
                self.get_or_open(space, &path, sealed)?
            }
        };
        let mut guard = handle.lock().unwrap_or_else(|e| e.into_inner());
        work(&mut guard)
    }

    /// Reads an existing space's messages if its SQLite file exists, without creating a folder for an unused space.
    pub fn query_if_exists(&self, space: &str, query: QueryOp) -> Result<Option<Value>, String> {
        let path = db_path_for(&self.base, space)?;
        let already_open = {
            let map = self.stores.lock().unwrap_or_else(|e| e.into_inner());
            map.contains_key(space)
        };
        if !already_open && !path.exists() {
            return Ok(None);
        }
        self.with_open_or_default(space, |store| store.execute_query(query))
            .map(Some)
    }

    pub fn query(&self, space: &str, query: QueryOp) -> Result<Value, String> {
        self.with_open_or_default(space, |store| store.execute_query(query))
    }

    pub fn write(
        &self,
        space: &str,
        messages: &[Value],
        only_if_absent: bool,
        delivery_update: Option<&DeliveryUpdate>,
        sync: bool,
    ) -> Result<WriteStoreResult, String> {
        self.with_open_or_default(space, |store| {
            let out = if let Some(upd) = delivery_update {
                let changed = store.update_delivery(upd)?;
                WriteStoreResult {
                    added: changed,
                    count: usize::from(changed),
                }
            } else if only_if_absent {
                if messages.len() != 1 {
                    return Err("onlyIfAbsent requires exactly one message".into());
                }
                let added = store.add_message(&messages[0])?;
                WriteStoreResult {
                    added,
                    count: usize::from(added),
                }
            } else {
                let count = store.put_messages(messages)?;
                WriteStoreResult {
                    added: count > 0,
                    count,
                }
            };
            if sync {
                store.sync()?;
            }
            Ok(out)
        })
    }

    pub fn delete(
        &self,
        space: &str,
        link_id: &str,
        message_id: Option<&str>,
    ) -> Result<(), String> {
        self.with_open_or_default(space, |store| match message_id {
            Some(mid) => store.delete_message(link_id, mid),
            None => store.delete_messages_for_link(link_id),
        })
    }

    /// Bytes on disk of every profile's SQLite message store (`messages/<space>/messages.sqlite`, `-wal`, `-shm`),
    /// for Settings' "Storage used". Reads file metadata only: never opens or unlocks a store, and makes no folder.
    pub fn disk_usage(&self) -> Result<u64, String> {
        let entries = match fs::read_dir(&self.base) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
            Err(e) => return Err(e.to_string()),
        };
        let mut total = 0u64;
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(space) = file_name.to_str() else {
                continue;
            };
            if check_space(space).is_err() {
                continue;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if !kind.is_dir() {
                continue;
            }
            let dir = entry.path();
            for name in [
                "messages.sqlite",
                "messages.sqlite-wal",
                "messages.sqlite-shm",
            ] {
                if let Ok(meta) = fs::symlink_metadata(dir.join(name)) {
                    if meta.is_file() {
                        total = total.saturating_add(meta.len());
                    }
                }
            }
        }
        Ok(total)
    }
}

async fn run_blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, String> + Send + 'static,
{
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|e| format!("Message store worker failed: {e}"))?
}

#[tauri::command]
pub async fn message_store_open(
    state: tauri::State<'_, MessageStoreManager>,
    space: String,
    sealed: Option<bool>,
    key_b64: Option<String>,
    reseal: Option<bool>,
    lock: Option<bool>,
    mark_migrated: Option<bool>,
) -> Result<OpenStoreResult, String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        manager.open_space(
            &space,
            sealed,
            key_b64.as_deref(),
            reseal.unwrap_or(false),
            lock.unwrap_or(false),
            mark_migrated.unwrap_or(false),
        )
    })
    .await
}

#[tauri::command]
pub async fn message_store_query(
    state: tauri::State<'_, MessageStoreManager>,
    space: String,
    query: QueryOp,
    only_if_exists: Option<bool>,
) -> Result<Value, String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        if matches!(query, QueryOp::GetDiskUsage) {
            check_space(&space)?;
            return serde_json::to_value(manager.disk_usage()?).map_err(|e| e.to_string());
        }
        if only_if_exists.unwrap_or(false) {
            Ok(manager
                .query_if_exists(&space, query)?
                .unwrap_or(Value::Null))
        } else {
            manager.query(&space, query)
        }
    })
    .await
}

#[tauri::command]
pub async fn message_store_write(
    state: tauri::State<'_, MessageStoreManager>,
    space: String,
    messages: Option<Vec<Value>>,
    only_if_absent: Option<bool>,
    delivery_update: Option<DeliveryUpdate>,
    sync: Option<bool>,
) -> Result<WriteStoreResult, String> {
    let manager = state.inner().clone();
    run_blocking(move || {
        manager.write(
            &space,
            messages.as_deref().unwrap_or(&[]),
            only_if_absent.unwrap_or(false),
            delivery_update.as_ref(),
            sync.unwrap_or(false),
        )
    })
    .await
}

#[tauri::command]
pub async fn message_store_delete(
    state: tauri::State<'_, MessageStoreManager>,
    space: String,
    link_id: String,
    message_id: Option<String>,
) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || manager.delete(&space, &link_id, message_id.as_deref())).await
}

#[tauri::command]
pub async fn message_store_close(
    state: tauri::State<'_, MessageStoreManager>,
    space: String,
) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || manager.close_space(&space)).await
}

#[tauri::command]
pub async fn message_store_drop(
    state: tauri::State<'_, MessageStoreManager>,
    space: String,
) -> Result<(), String> {
    let manager = state.inner().clone();
    run_blocking(move || manager.drop_space(&space)).await
}

#[cfg(test)]
mod tests {
    // covers: storage.indexeddb
    use super::*;
    use serde_json::json;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ghostly-desktop-msg-store-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    fn msg(link_id: &str, id: &str, ts: i64, text: &str) -> Value {
        json!({
            "linkId": link_id,
            "id": id,
            "timestamp": ts,
            "sender": "peer",
            "text": text,
            "via": "datalink"
        })
    }

    #[test]
    fn crud_pagination_delivery_and_summary_parity() {
        let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions::default()).unwrap();
        let m1 = msg("chat-1", "a", 10, "first");
        let m2 = msg("chat-1", "b", 20, "second");
        let m3 = msg("chat-1", "c", 20, "third");
        let mut m4 = msg("chat-1", "d", 30, "sending mine");
        m4["sender"] = json!("me");
        m4["delivery"] = json!("sending");

        assert!(store.add_message(&m1).unwrap());
        assert!(
            !store.add_message(&m1).unwrap(),
            "duplicate add returns false"
        );
        store
            .put_messages(&[m2.clone(), m3.clone(), m4.clone()])
            .unwrap();

        assert!(store.has_message("chat-1", "b").unwrap());
        assert!(!store.has_message("chat-1", "missing").unwrap());
        assert_eq!(store.get_message("chat-1", "b").unwrap(), Some(m2.clone()));

        let by_id = store
            .get_messages_by_id(
                "chat-1",
                &["c".into(), "missing".into(), "a".into(), "c".into()],
            )
            .unwrap();
        assert_eq!(
            by_id,
            vec![Some(m3.clone()), None, Some(m1.clone()), Some(m3.clone())]
        );

        let tail = store.get_message_page("chat-1", 2, None, None).unwrap();
        assert_eq!(tail.messages, vec![m3.clone(), m4.clone()]);
        assert!(tail.more);

        let older = store
            .get_message_page(
                "chat-1",
                2,
                Some(&MessageCursor {
                    timestamp: 20.0,
                    id: Some("c".into()),
                }),
                None,
            )
            .unwrap();
        assert_eq!(older.messages, vec![m1.clone(), m2.clone()]);
        assert!(!older.more);

        let forward = store
            .get_message_page(
                "chat-1",
                5,
                Some(&MessageCursor {
                    timestamp: 30.0,
                    id: Some("d".into()),
                }),
                Some(&MessageCursor {
                    timestamp: 20.0,
                    id: Some("b".into()),
                }),
            )
            .unwrap();
        assert_eq!(forward.messages, vec![m3.clone()]);
        assert!(!forward.more);

        // Delivery transitions respect terminal `delivered` state.
        assert!(store
            .update_delivery(&DeliveryUpdate {
                link_id: "chat-1".into(),
                id: "d".into(),
                delivery: "delivered".into(),
                delivery_error: None,
                via: Some("hold".into()),
                resend_until: None,
                has_resend_until: true,
            })
            .unwrap());
        assert!(!store
            .update_delivery(&DeliveryUpdate {
                link_id: "chat-1".into(),
                id: "d".into(),
                delivery: "failed".into(),
                delivery_error: Some("late timeout".into()),
                via: None,
                resend_until: None,
                has_resend_until: false,
            })
            .unwrap());
        let delivered = store.get_message("chat-1", "d").unwrap().unwrap();
        assert_eq!(delivered["delivery"], "delivered");
        assert_eq!(delivered["via"], "hold");

        let summary = store
            .get_message_summary("chat-1", Some(false), None, Some(2))
            .unwrap();
        assert_eq!(summary.newest_row.as_ref().unwrap()["id"], "d");
        assert_eq!(summary.last_message.as_ref().unwrap()["id"], "d");
        assert_eq!(summary.last_peer_message.as_ref().unwrap()["id"], "c");
        assert!(!summary.truncated);

        store.delete_message("chat-1", "b").unwrap();
        assert!(!store.has_message("chat-1", "b").unwrap());
        assert_eq!(
            store
                .get_chat_summary("chat-1")
                .unwrap()
                .unwrap()
                .message_count,
            3
        );

        store.delete_messages_for_link("chat-1").unwrap();
        assert!(store.get_messages("chat-1").unwrap().is_empty());
        assert!(store.get_chat_summary("chat-1").unwrap().is_none());
    }

    #[test]
    fn secondary_indexes_serve_file_payment_wire_reply_card_and_frame_lookups() {
        let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions::default()).unwrap();
        let mut f = msg("chat-idx", "f1", 10, "");
        f["file"] =
            json!({"id": "file-abc", "name": "report.pdf", "size": 99, "mime": "application/pdf"});
        let mut p_peer = msg("chat-idx", "p_peer", 20, "21 sats");
        p_peer["paymentId"] = json!("pay-shared");
        let mut p_me = msg("chat-idx", "p_me", 30, "21 sats");
        p_me["sender"] = json!("me");
        p_me["paymentId"] = json!("pay-shared");
        let mut w1 = msg("chat-idx", "w_a", 40, "hello");
        w1["wireId"] = json!("wire-42");
        let mut r_b = msg("chat-idx", "r_b", 50, "reply b");
        r_b["replyTo"] = json!({"id": "wire-42", "snippet": "hello", "messageId": "w_a"});
        let mut r_a = msg("chat-idx", "r_a", 50, "reply a");
        r_a["replyTo"] = json!({"id": "wire-42", "snippet": "hello", "messageId": "w_a"});
        let mut card = msg("group:ops", "c1", 60, "task fallback");
        card["card"] = json!({"kind": "task", "id": "t1", "title": "Build", "status": "running"});
        card["frame"] = json!({"t": "group-msg", "g": "ops"});

        store
            .put_messages(&[
                f.clone(),
                p_peer.clone(),
                p_me.clone(),
                w1.clone(),
                r_b,
                r_a,
                card,
            ])
            .unwrap();

        assert_eq!(
            store
                .find_by_file_id("chat-idx", "file-abc")
                .unwrap()
                .unwrap()["id"],
            "f1"
        );
        assert!(store
            .find_by_file_id("chat-idx", "missing")
            .unwrap()
            .is_none());
        assert_eq!(
            store
                .find_by_payment_id("chat-idx", "pay-shared", None)
                .unwrap()
                .unwrap()["id"],
            "p_peer"
        );
        assert_eq!(
            store
                .find_by_payment_id("chat-idx", "pay-shared", Some("me"))
                .unwrap()
                .unwrap()["id"],
            "p_me"
        );
        assert_eq!(
            store.find_by_wire_id("chat-idx", "wire-42").unwrap()[0]["id"],
            "w_a"
        );
        let replies: Vec<String> = store
            .find_by_reply_to("chat-idx", "w_a")
            .unwrap()
            .into_iter()
            .map(|m| m["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(replies, vec!["r_a", "r_b"]);
        assert_eq!(store.get_card_messages().unwrap().len(), 1);
        assert_eq!(store.get_file_messages("chat-idx").unwrap().len(), 1);
        assert_eq!(store.get_framed_messages("group:ops").unwrap().len(), 1);
    }

    #[test]
    fn dense_query_found_only_far_back_switches_to_fts_under_max_scan() {
        // The chat list's search asks with `max_scan` (512): a word in over 256 rows of the chat, all of them older than
        // its newest 1,000, is found in one call, not after a walk of 512 rows a call.
        let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions::default()).unwrap();
        let mut batch = Vec::with_capacity(1_300);
        for i in 0..1_300 {
            let text = if i < 300 {
                format!("farneedle {i}")
            } else {
                format!("nothing here {i}")
            };
            batch.push(msg("chat-deep", &format!("r_{i:04}"), 1_000 + i, &text));
        }
        store.put_messages(&batch).unwrap();

        let page = store
            .search_messages("farneedle", Some("chat-deep"), None, 1, None, Some(512))
            .unwrap();
        assert_eq!(page.messages.len(), 1);
        assert_eq!(page.messages[0]["id"], "r_0299");
        // 256 misses, then the first row the index names.
        assert_eq!(page.scanned, 257);
        let next = page.next_cursor.expect("older matches are left");
        assert_eq!(next.id, "r_0299");

        // Within a smaller budget the walk stops at it, and its cursor goes on from there.
        let short = store
            .search_messages("farneedle", Some("chat-deep"), None, 1, None, Some(100))
            .unwrap();
        assert!(short.messages.is_empty());
        assert_eq!(short.scanned, 100);
        assert_eq!(short.next_cursor.unwrap().id, "r_1200");
    }

    #[test]
    fn trigram_fts_handles_rare_and_dense_queries_folding_system_lines_and_max_scan() {
        let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions::default()).unwrap();

        let mut join_row = msg("chat-1", "join_1", 5, "👋 Alice joined");
        join_row["joinLine"] = json!(true);
        let refusal_row = json!({
            "linkId": "chat-1",
            "id": "peer_1_refused",
            "timestamp": 6,
            "sender": "peer",
            "via": "datalink",
            "text": "Could not receive 21 sats: Cafe closed",
            "notice": {"type": "paymentRefused", "amount": 21, "network": "mainnet", "reason": "Cafe closed"}
        });
        let mut pay_row = msg("chat-1", "pay_1", 7, "Café payment");
        pay_row["paymentId"] = json!("p-1");
        let hit_accent = msg("chat-1", "hit_1", 10, "First **Ação** & Café");
        let hit_link = msg(
            "chat-1",
            "hit_2",
            20,
            "Doc [cAfE](https://hidden.example/secret-slug)",
        );
        let mut hit_file = msg("chat-1", "hit_3", 30, "");
        hit_file["file"] = json!({"id": "f-1", "name": "ＣＡＦＥ-menu.ＰＤＦ", "size": 12, "mime": "application/pdf"});
        store
            .put_messages(&[
                join_row,
                refusal_row,
                pay_row,
                hit_accent,
                hit_link,
                hit_file,
            ])
            .unwrap();

        // Rare substring query (`<= 256` FTS matches) uses FTS probe and folds accents + fullwidth chars.
        let rare = store
            .search_messages("  *cafe*  ", Some("chat-1"), None, 10, None, None)
            .unwrap();
        let rare_ids: Vec<&str> = rare
            .messages
            .iter()
            .map(|m| m["id"].as_str().unwrap())
            .collect();
        assert_eq!(rare_ids, vec!["hit_3", "hit_2", "hit_1"]);
        assert!(rare.next_cursor.is_none());

        // URL inside markdown link is searched too (`withLinks` variant), while join/refusal/payment rows are excluded.
        let link_url = store
            .search_messages("secret-slug", Some("chat-1"), None, 10, None, None)
            .unwrap();
        assert_eq!(link_url.messages.len(), 1);
        assert_eq!(link_url.messages[0]["id"], "hit_2");
        assert!(store
            .search_messages("joined", Some("chat-1"), None, 10, None, None)
            .unwrap()
            .messages
            .is_empty());
        assert!(store
            .search_messages("Cafe closed", Some("chat-1"), None, 10, None, None)
            .unwrap()
            .messages
            .is_empty());

        // Dense common term (`> 256` matches across messages) streams newest-first and honors `max_scan` + cursor.
        let mut dense_batch = Vec::with_capacity(320);
        for i in 0..320 {
            dense_batch.push(msg(
                "chat-dense",
                &format!("d_{i:04}"),
                1_000 + i,
                &format!("commonneedle row {i}"),
            ));
        }
        store.put_messages(&dense_batch).unwrap();

        let page1 = store
            .search_messages("commonneedle", Some("chat-dense"), None, 3, None, Some(2))
            .unwrap();
        // `max_scan: 2` stops after inspecting the 2 newest rows (`d_0319`, `d_0318`) even though `limit` is 3.
        assert_eq!(page1.messages.len(), 2);
        assert_eq!(page1.messages[0]["id"], "d_0319");
        assert_eq!(page1.messages[1]["id"], "d_0318");
        assert!(page1.next_cursor.is_some());

        let page2 = store
            .search_messages(
                "commonneedle",
                Some("chat-dense"),
                None,
                2,
                page1.next_cursor.as_ref(),
                Some(5),
            )
            .unwrap();
        assert_eq!(page2.messages.len(), 2);
        assert_eq!(page2.messages[0]["id"], "d_0317");
        assert_eq!(page2.messages[1]["id"], "d_0316");
        assert_eq!((page1.scanned, page2.scanned), (2, 2));

        // `scanned` counts every row inspected, the ones that don't match included (a short query walks every row).
        let mut sparse_batch = Vec::with_capacity(41);
        for i in 0..40 {
            sparse_batch.push(msg(
                "chat-sparse",
                &format!("s_{i:04}"),
                1_000 + i,
                "nothing here",
            ));
        }
        sparse_batch.push(msg("chat-sparse", "s_old", 900, "zq at last"));
        store.put_messages(&sparse_batch).unwrap();
        let sparse = store
            .search_messages("zq", Some("chat-sparse"), None, 5, None, Some(30))
            .unwrap();
        assert!(sparse.messages.is_empty());
        assert_eq!(sparse.scanned, 30);
        let rest = store
            .search_messages(
                "zq",
                Some("chat-sparse"),
                None,
                5,
                sparse.next_cursor.as_ref(),
                None,
            )
            .unwrap();
        assert_eq!(rest.messages[0]["id"], "s_old");
        assert_eq!(rest.scanned, 11);

        assert_eq!(
            store
                .search_chats(
                    &["chat-dense".into(), "empty".into(), "chat-1".into()],
                    "acao"
                )
                .unwrap(),
            vec!["chat-1".to_string()]
        );
    }

    #[test]
    fn fold_text_and_query_trim_match_js_final_sigma_and_whitespace_rules() {
        let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions::default()).unwrap();
        store
            .put_messages(&[
                msg("greek", "lower", 10, "η οδος"),
                msg("greek", "upper", 20, "Η ΟΔΟΣ"),
                msg("greek", "polytonic", 30, "ἡ ὁδός"),
                msg(
                    "greek",
                    "nel_link",
                    40,
                    "See [guide](https://example.test/\u{85}url) next",
                ),
            ])
            .unwrap();

        assert_eq!(fold_text("ΟΔΟΣ"), "οδος");
        assert_eq!(fold_text("οδος"), "οδος");

        // Searching either uppercase `ΟΔΟΣ` or lowercase `οδος` (including U+FEFF BOM padding)
        // matches all three Greek rows in newest-first order, matching JS `foldText`.
        for query in ["ΟΔΟΣ", "οδος", "\u{feff}ΟΔΟΣ\u{feff}", " \u{feff}οδος "] {
            let ids: Vec<String> = store
                .search_messages(query, Some("greek"), None, 10, None, None)
                .unwrap()
                .messages
                .iter()
                .map(|m| m["id"].as_str().unwrap().to_string())
                .collect();
            assert_eq!(ids, vec!["polytonic", "upper", "lower"], "query: {query:?}");
        }

        // ECMAScript `trim` and `\s` do NOT treat U+0085 (NEL) as whitespace: a query padded with
        // U+0085 preserves U+0085, and `[guide](https://example.test/\u{85}url) next` strips the
        // link target so shown text `"see guide next"` matches `"guide next"`.
        assert_eq!(
            normalize_search_query("\u{85}cafe\u{85}"),
            "\u{85}cafe\u{85}"
        );
        let nel_hits: Vec<String> = store
            .search_messages("guide next", Some("greek"), None, 10, None, None)
            .unwrap()
            .messages
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(nel_hits, vec!["nel_link"]);
    }

    #[test]
    fn sealed_mode_encrypts_payloads_blinds_indexes_keeps_fts_empty_and_reseals_cleanly() {
        let dir = scratch("sealed");
        let path = dir.join("p1").join("messages.sqlite");
        let key = [0x42u8; SEAL_KEY_BYTES];
        let wrong_key = [0x99u8; SEAL_KEY_BYTES];

        let mut store = SqliteMessageStore::open(
            &path,
            SqliteStoreOptions {
                sealed: true,
                key: Some(key),
                busy_timeout_ms: None,
            },
        )
        .unwrap();

        let mut secret_msg = msg(
            "secret-link-alpha",
            "secret-msg-id-1",
            100,
            "top-secret-body-phrase",
        );
        secret_msg["file"] = json!({"id": "secret-file-id-9", "name": "classified.pdf", "size": 10, "mime": "application/pdf"});
        secret_msg["wireId"] = json!("secret-wire-id-9");
        secret_msg["replyTo"] =
            json!({"id": "secret-ref-9", "snippet": " hush ", "messageId": "secret-target-9"});
        let mut secret_pay = msg("secret-link-alpha", "secret-pay-row-2", 110, "21 sats");
        secret_pay["paymentId"] = json!("secret-pay-id-9");
        store.add_message(&secret_msg).unwrap();
        store.add_message(&secret_pay).unwrap();
        assert_eq!(
            store.fts_row_count().unwrap(),
            0,
            "sealed FTS stays strictly empty"
        );
        store.sync().unwrap();

        // Raw bytes on disk must contain zero plaintext identifiers or message text.
        let raw_bytes = fs::read(&path).unwrap();
        let raw_lossy = String::from_utf8_lossy(&raw_bytes);
        for needle in [
            "secret-link-alpha",
            "secret-msg-id-1",
            "top-secret-body-phrase",
            "classified.pdf",
            "secret-file-id-9",
            "secret-pay-id-9",
            "secret-wire-id-9",
            "secret-target-9",
        ] {
            assert!(
                !raw_lossy.contains(needle),
                "raw sqlite leaked plaintext secret: {needle}"
            );
        }

        // Blind-indexed lookups still resolve in O(log N) while unlocked.
        assert_eq!(
            store
                .find_by_file_id("secret-link-alpha", "secret-file-id-9")
                .unwrap()
                .unwrap()["id"],
            "secret-msg-id-1"
        );
        assert_eq!(
            store
                .find_by_payment_id("secret-link-alpha", "secret-pay-id-9", None)
                .unwrap()
                .unwrap()["id"],
            "secret-pay-row-2"
        );
        assert_eq!(
            store
                .find_by_wire_id("secret-link-alpha", "secret-wire-id-9")
                .unwrap()[0]["id"],
            "secret-msg-id-1"
        );
        assert_eq!(
            store
                .find_by_reply_to("secret-link-alpha", "secret-target-9")
                .unwrap()[0]["id"],
            "secret-msg-id-1"
        );
        assert_eq!(
            store
                .search_messages("classified", Some("secret-link-alpha"), None, 5, None, None)
                .unwrap()
                .messages[0]["id"],
            "secret-msg-id-1"
        );

        // Locking zeroes keys and refuses every read/write until unlocked with the right key.
        store.lock();
        assert!(store.locked());
        assert_eq!(
            store.get_messages("secret-link-alpha").unwrap_err(),
            LOCKED_ERROR
        );
        assert_eq!(store.unlock(&wrong_key).unwrap_err(), "Wrong profile key");
        store.unlock(&key).unwrap();
        assert_eq!(store.get_messages("secret-link-alpha").unwrap().len(), 2);
        drop(store);

        // Unsealed -> sealed atomic reseal removes FTS rows and encrypts existing rows.
        let unsealed_path = dir.join("p2").join("messages.sqlite");
        {
            let mut plain =
                SqliteMessageStore::open(&unsealed_path, SqliteStoreOptions::default()).unwrap();
            plain
                .add_message(&msg("chat-plain", "m1", 50, "unsealed body before reseal"))
                .unwrap();
            plain.mark_migrated_from_legacy().unwrap();
            assert!(plain.fts_row_count().unwrap() > 0);
        }
        reseal_store_file(&unsealed_path, &key).unwrap();
        let reopened = SqliteMessageStore::open(
            &unsealed_path,
            SqliteStoreOptions {
                sealed: true,
                key: Some(key),
                busy_timeout_ms: None,
            },
        )
        .unwrap();
        assert!(reopened.is_migrated_from_legacy().unwrap());
        assert_eq!(reopened.fts_row_count().unwrap(), 0);
        assert_eq!(
            reopened.get_message("chat-plain", "m1").unwrap().unwrap()["text"],
            "unsealed body before reseal"
        );
        let resealed_raw = String::from_utf8_lossy(&fs::read(&unsealed_path).unwrap()).into_owned();
        assert!(!resealed_raw.contains("unsealed body before reseal"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn manager_refuses_path_traversal_bounds_payloads_isolates_profiles_and_wipes_cleanly() {
        let dir = scratch("manager");
        let manager = MessageStoreManager::new(dir.clone());

        for bad_space in [
            "",
            ".",
            "..",
            ".hidden",
            "../escape",
            "ghostly/../escape",
            "a/b",
            "a\\b",
            "space name",
            &"x".repeat(101),
        ] {
            assert!(
                manager
                    .open_space(bad_space, None, None, false, false, false)
                    .is_err(),
                "accepted unsafe space: {bad_space}"
            );
            assert!(manager.drop_space(bad_space).is_err());
        }

        manager
            .write(
                "ghostly",
                &[msg("c1", "m1", 1, "alpha profile only")],
                false,
                None,
                true,
            )
            .unwrap();
        manager
            .write(
                "ghostly_work",
                &[msg("c1", "m1", 2, "work profile only")],
                false,
                None,
                true,
            )
            .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&dir).unwrap().permissions().mode() & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(dir.join("ghostly"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            assert_eq!(
                fs::metadata(dir.join("ghostly/messages.sqlite"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        // Oversized message payload is refused cleanly without corrupting stored rows.
        let huge = msg("c1", "huge", 3, &"x".repeat(MAX_ROW_BYTES + 64));
        assert!(manager
            .write("ghostly", &[huge], false, None, false)
            .is_err());

        let alpha = manager
            .query(
                "ghostly",
                QueryOp::GetMessages {
                    link_id: "c1".into(),
                },
            )
            .unwrap();
        let work = manager
            .query(
                "ghostly_work",
                QueryOp::GetMessages {
                    link_id: "c1".into(),
                },
            )
            .unwrap();
        assert_eq!(alpha[0]["text"], "alpha profile only");
        assert_eq!(work[0]["text"], "work profile only");

        // Wiping `ghostly_work` removes its directory completely while leaving `ghostly` intact.
        manager.drop_space("ghostly_work").unwrap();
        assert!(!dir.join("ghostly_work").exists());
        assert_eq!(
            manager
                .query_if_exists(
                    "ghostly_work",
                    QueryOp::GetMessages {
                        link_id: "c1".into()
                    }
                )
                .unwrap(),
            None
        );
        assert!(dir.join("ghostly/messages.sqlite").exists());

        manager.close_all();
        let _ = fs::remove_dir_all(&dir);
    }

    /// A row the summary scan must not read: it no longer decodes, so a scan reaching it fails the write or delete.
    fn damage_row(store: &SqliteMessageStore, link_id: &str, id: &str) {
        let changed = store
            .conn
            .execute(
                "UPDATE messages SET payload = x'00' WHERE link_id = ?1 AND id = ?2",
                params![store.seal.link_col(link_id), store.seal.id_col(link_id, id)],
            )
            .unwrap();
        assert_eq!(changed, 1);
    }

    #[test]
    fn summary_recompute_reads_only_back_to_the_fields_that_dropped() {
        for sealed in [false, true] {
            let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions {
                sealed,
                key: sealed.then_some([5u8; SEAL_KEY_BYTES]),
                busy_timeout_ms: None,
            })
            .unwrap();
            // A 1:1 chat, mine and the peer's in turn: nobody is ever mentioned in it.
            let rows: Vec<Value> = (0..40)
                .map(|i| {
                    let mut m = msg("chat-1", &format!("m{i:02}"), 100 + i, "hello");
                    if i % 2 == 0 {
                        m["sender"] = json!("me");
                    }
                    m
                })
                .collect();
            store.put_messages(&rows).unwrap();
            damage_row(&store, "chat-1", "m00");

            // The newest (the peer's), then the newest again (mine): two rows back hold every timestamp left.
            store.delete_message("chat-1", "m39").unwrap();
            store.delete_message("chat-1", "m38").unwrap();
            let s = store.get_chat_summary("chat-1").unwrap().unwrap();
            assert_eq!(
                (
                    s.message_count,
                    s.last_message_at,
                    s.last_said_at,
                    s.last_peer_at,
                    s.last_mention_at
                ),
                (38, 137.0, 137.0, 137.0, 0.0),
                "sealed={sealed}"
            );

            // An update that moves the newest row back in time.
            let mut moved = rows[37].clone();
            moved["timestamp"] = json!(50);
            store.put_messages(&[moved]).unwrap();
            let s = store.get_chat_summary("chat-1").unwrap().unwrap();
            assert_eq!(
                (
                    s.last_message_at,
                    s.last_said_at,
                    s.last_peer_at,
                    s.last_mention_at
                ),
                (136.0, 136.0, 135.0, 0.0),
                "sealed={sealed}"
            );

            // A group whose only other mention is far back: the scan goes as far as that row, and finds it.
            let mut group: Vec<Value> = (0..30)
                .map(|i| msg("group:g1", &format!("g{i:02}"), 100 + i, "hi"))
                .collect();
            group[5]["mentioned"] = json!(true);
            group[25]["mentioned"] = json!(true);
            store.put_messages(&group).unwrap();
            damage_row(&store, "group:g1", "g00");
            store.delete_message("group:g1", "g25").unwrap();
            let s = store.get_chat_summary("group:g1").unwrap().unwrap();
            assert_eq!(
                (s.message_count, s.last_message_at, s.last_mention_at),
                (29, 129.0, 105.0),
                "sealed={sealed}"
            );
        }
    }

    #[test]
    fn ties_at_one_timestamp_order_by_utf16_code_unit_as_in_the_web_store() {
        let (ff10, grin) = ("\u{ff10}", "\u{1f600}");
        let ids = ["a", ff10, grin, "b\u{fffd}", "b\u{1f600}"];
        // The web store's (JS string) order: an astral id's surrogates come before U+FFxx, though UTF-8 puts it after.
        let asc = ["a", "b\u{1f600}", "b\u{fffd}", grin, ff10];
        let cursor = |id: &str| MessageCursor {
            timestamp: 50.0,
            id: Some(id.into()),
        };
        let page_ids = |page: MessagePage| -> Vec<String> {
            page.messages
                .iter()
                .map(|m| msg_id(m).to_string())
                .collect()
        };
        for sealed in [false, true] {
            let mut store = SqliteMessageStore::open_in_memory(SqliteStoreOptions {
                sealed,
                key: sealed.then_some([5u8; SEAL_KEY_BYTES]),
                busy_timeout_ms: None,
            })
            .unwrap();
            let mut rows: Vec<Value> = ids.iter().map(|id| msg("L", id, 50, "tie")).collect();
            rows.push(msg("L", "z", 51, "after"));
            store.put_messages(&rows).unwrap();

            let all: Vec<String> = store
                .get_messages("L")
                .unwrap()
                .iter()
                .map(|m| msg_id(m).to_string())
                .collect();
            let mut want: Vec<String> = asc.iter().map(|id| id.to_string()).collect();
            want.push("z".into());
            assert_eq!(all, want, "getMessages sealed={sealed}");

            let tail = store.get_message_page("L", 2, None, None).unwrap();
            assert!(tail.more, "sealed={sealed}");
            assert_eq!(page_ids(tail), vec![ff10, "z"], "tail sealed={sealed}");

            for at in 1..asc.len() {
                let older = store
                    .get_message_page("L", 1, Some(&cursor(asc[at])), None)
                    .unwrap();
                assert_eq!(
                    page_ids(older),
                    vec![asc[at - 1]],
                    "before {at} sealed={sealed}"
                );
                let newer = store
                    .get_message_page("L", 1, None, Some(&cursor(asc[at - 1])))
                    .unwrap();
                assert_eq!(page_ids(newer), vec![asc[at]], "after {at} sealed={sealed}");
            }
            let between = store
                .get_message_page("L", 10, Some(&cursor(ff10)), Some(&cursor("a")))
                .unwrap();
            assert_eq!(
                page_ids(between),
                asc[1..asc.len() - 1].to_vec(),
                "between sealed={sealed}"
            );
        }
    }

    fn escrow_frame(id: &str) -> String {
        format!("🔒 Proposed 2-of-3 Taproot escrow {id}\n```pls-escrow\n{{\"t\":\"propose\",\"id\":\"{id}\"}}\n```")
    }

    fn market_frame(id: &str) -> String {
        format!("🛒 Listing\n```pls-market\n{{\"id\":\"{id}\"}}\n```")
    }

    fn filler(link_id: &str, i: usize) -> Value {
        let text = if i % 17 == 0 {
            format!("talking about pls-escrow and pls-market, no block {i}")
        } else {
            format!("message {i} in {link_id}")
        };
        let mut m = msg(
            link_id,
            &format!("f_{link_id}_{i}"),
            1_000 + i as i64,
            &text,
        );
        if i % 11 == 0 {
            m["replyTo"] = json!({"id": "w", "messageId": format!("f_{link_id}_{}", i.max(1) - 1), "snippet": "earlier"});
        }
        if i % 13 == 0 {
            m["card"] = json!({"kind": "task", "id": format!("t{i}"), "title": "Build", "status": "running"});
        }
        m
    }

    fn ids(rows: Vec<Value>) -> Vec<String> {
        rows.into_iter()
            .map(|m| m["id"].as_str().unwrap().to_string())
            .collect()
    }

    /// Per scope, the escrow index's rows and the whole history filtered by `carries_escrow_block`, which must agree.
    fn index_and_scan(store: &SqliteMessageStore, scopes: &[&str]) -> Vec<Vec<String>> {
        scopes
            .iter()
            .map(|scope| {
                let scanned: Vec<Value> = store
                    .get_messages(scope)
                    .unwrap()
                    .into_iter()
                    .filter(carries_escrow_block)
                    .collect();
                let indexed = store.get_escrow_block_messages(scope).unwrap();
                assert_eq!(indexed, scanned, "{scope}: index vs whole-chat read");
                ids(indexed)
            })
            .collect()
    }

    fn escrow_index_rows(store: &SqliteMessageStore) -> i64 {
        store
            .conn
            .query_row("SELECT count(*) FROM escrow_block_rows", [], |r| r.get(0))
            .unwrap()
    }

    #[test]
    fn carries_escrow_block_accepts_what_the_engine_filter_accepts() {
        let ts = include_str!("../../../packages/browser/src/shared/plsEscrowFilter.ts");
        assert!(
            ts.contains(&format!(
                "export const ESCROW_BLOCK_INDEX_VERSION = {ESCROW_BLOCK_INDEX_VERSION};"
            )),
            "plsEscrowFilter.ts bumped ESCROW_BLOCK_INDEX_VERSION: update carries_escrow_block and the constant here"
        );
        assert!(ts.contains(
            r#"if (typeof text === "string" && (text.includes("```pls-escrow") || text.includes("```pls-market"))) return true;
  return message.card?.kind === "escrow";"#
        ));
        for (row, carries) in [
            (json!({"text": escrow_frame("esc_1")}), true),
            (json!({"text": market_frame("pls-1")}), true),
            (json!({"text": "```pls-market"}), true),
            (
                json!({"text": "", "card": {"kind": "escrow", "id": "esc_1"}}),
                true,
            ),
            (json!({"card": {"kind": "escrow"}}), true),
            (
                json!({"text": "pls-escrow and pls-market without a fence"}),
                false,
            ),
            (json!({"text": "``` pls-escrow\n{}\n```"}), false),
            (json!({"text": "x", "card": {"kind": "task"}}), false),
            (json!({"text": 7, "card": [{"kind": "escrow"}]}), false),
            (json!({"text": null, "card": null}), false),
            (json!({}), false),
        ] {
            assert_eq!(carries_escrow_block(&row), carries, "{row}");
        }
    }

    #[test]
    fn escrow_index_answers_as_whole_chat_reads_over_every_write_path_edit_delete_and_rebuild() {
        let dir = scratch("escrow-index");
        let path = dir.join("p1").join("messages.sqlite");
        let mut store = SqliteMessageStore::open(&path, SqliteStoreOptions::default()).unwrap();
        let scopes = ["group:desk", "c_seller", "c_arb", "c_gone", "c_owner"];
        for scope in scopes {
            let rows: Vec<Value> = (0..120).map(|i| filler(scope, i)).collect();
            store.put_messages(&rows).unwrap();
        }
        assert_eq!(
            index_and_scan(&store, &scopes),
            vec![Vec::<String>::new(); 5]
        );

        // Group escrow rows reach the store by every path that writes them: the engine's own (add_message), device sync
        // (a one-row put), the companion/bulk store (put_messages), a group payment note re-placed (get, then put keeping
        // the stored timestamp), and an older build that knows nothing of the index (a raw row INSERT).
        let mut traded: Vec<Value> = Vec::new();
        for i in 0..12 {
            let mut m = msg(
                "group:desk",
                &format!("g_{i}"),
                5_000 + i,
                &escrow_frame(&format!("esc_{i}")),
            );
            if i % 3 == 0 {
                m["card"] =
                    json!({"kind": "escrow", "id": format!("esc_{i}"), "status": "proposed"});
            }
            if i == 5 {
                m["text"] = json!(market_frame("pls-offer-1"));
            }
            traded.push(m);
        }
        let mut bulk = Vec::new();
        for (i, m) in traded.iter().enumerate() {
            match i % 4 {
                0 => assert!(store.add_message(m).unwrap()),
                1 => assert_eq!(store.put_messages(std::slice::from_ref(m)).unwrap(), 1),
                2 => bulk.push(m.clone()),
                _ => {
                    let l_col = store.seal.link_col("group:desk");
                    let i_col = store.seal.id_col("group:desk", m["id"].as_str().unwrap());
                    let payload = store.seal.encode_row(&l_col, &i_col, m).unwrap();
                    store
                        .conn
                        .execute(
                            "INSERT INTO messages (link_id, scope_id, id, sort_ts, sender, payload) VALUES (?1, ?1, ?2, ?3, 'peer', ?4)",
                            params![l_col, i_col, msg_timestamp(m), payload],
                        )
                        .unwrap();
                }
            }
        }
        store.put_messages(&bulk).unwrap();
        for m in traded.iter().filter(|m| m.get("card").is_some()) {
            let kept = store
                .get_message("group:desk", m["id"].as_str().unwrap())
                .unwrap()
                .unwrap();
            let mut replaced = m.clone();
            replaced["timestamp"] = kept["timestamp"].clone();
            replaced["card"]["status"] = json!("funded");
            store.put_messages(&[replaced]).unwrap();
        }
        // A listing in a 1:1 chat, one in a chat later forgotten, and an owner's Approve press (a plain reply).
        let mut listing = msg("c_seller", "l_1to1", 6_000, &market_frame("pls-1to1"));
        listing["sender"] = json!("me");
        listing["delivery"] = json!("sending");
        store.put_messages(&[listing]).unwrap();
        store
            .add_message(&msg("c_gone", "l_gone", 6_001, &market_frame("pls-gone")))
            .unwrap();
        let mut press = msg("c_owner", "press", 6_002, "Approve");
        press["replyTo"] = json!({"id": "w", "messageId": "f_c_owner_5", "snippet": "?"});
        store.add_message(&press).unwrap();

        let first = index_and_scan(&store, &scopes);
        assert_eq!(first[0].len(), 12);
        assert_eq!(first[1], vec!["l_1to1"]);
        assert_eq!(first[3], vec!["l_gone"]);
        assert!(
            first[4].is_empty(),
            "a plain reply is found through the reply index, not this one"
        );

        // Edits: a filler row gains a market block (an older build's raw UPDATE), the group listing loses its block
        // (a rewrite), and a delivery update rewrites a carrying row unchanged.
        let mut gained = filler("c_arb", 7);
        gained["text"] = json!(market_frame("pls-added"));
        let l_col = store.seal.link_col("c_arb");
        let i_col = store.seal.id_col("c_arb", "f_c_arb_7");
        let payload = store.seal.encode_row(&l_col, &i_col, &gained).unwrap();
        store
            .conn
            .execute(
                "UPDATE messages SET payload = ?1 WHERE link_id = ?2 AND id = ?3",
                params![payload, l_col, i_col],
            )
            .unwrap();
        let mut lost = traded[5].clone();
        lost["text"] = json!("never mind");
        store.put_messages(&[lost]).unwrap();
        assert!(store
            .update_delivery(&DeliveryUpdate {
                link_id: "c_seller".into(),
                id: "l_1to1".into(),
                delivery: "delivered".into(),
                delivery_error: None,
                via: None,
                resend_until: None,
                has_resend_until: false,
            })
            .unwrap());
        let edited = index_and_scan(&store, &scopes);
        assert_eq!(edited[0].len(), 11);
        assert_eq!(edited[2], vec!["f_c_arb_7"]);
        assert_eq!(
            store.get_escrow_block_messages("c_seller").unwrap()[0]["delivery"],
            "delivered"
        );

        // Deletes: one listing row, then a whole chat forgotten.
        store.delete_message("c_seller", "l_1to1").unwrap();
        store.delete_messages_for_link("c_gone").unwrap();
        let after_deletes = index_and_scan(&store, &scopes);
        assert!(after_deletes[1].is_empty() && after_deletes[3].is_empty());
        let indexed_rows = escrow_index_rows(&store);
        assert_eq!(indexed_rows, 12);

        // Rebuilds: the stamp of an older index version, then the index table and a trigger gone (a downgrade or a
        // tool), then the stamp gone: each reopen empties the index and the next read rebuilds it from the rows.
        for damage in [
            "UPDATE meta SET value = 0 WHERE name = 'escrow_block_index'",
            "DROP TABLE escrow_block_rows; DROP TRIGGER escrow_block_inserted",
            "DELETE FROM meta WHERE name = 'escrow_block_index'",
        ] {
            store.conn.execute_batch(damage).unwrap();
            drop(store);
            store = SqliteMessageStore::open(&path, SqliteStoreOptions::default()).unwrap();
            assert_eq!(escrow_index_rows(&store), 0, "{damage}");
            assert_eq!(index_and_scan(&store, &scopes), after_deletes, "{damage}");
            assert_eq!(escrow_index_rows(&store), indexed_rows, "{damage}");
        }
        // A whole index at the current version is kept as it is on open: nothing is queued again.
        drop(store);
        store = SqliteMessageStore::open(&path, SqliteStoreOptions::default()).unwrap();
        assert_eq!(escrow_index_rows(&store), indexed_rows);
        let queued: i64 = store
            .conn
            .query_row("SELECT count(*) FROM escrow_block_pending", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(queued, 0);
        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn escrow_index_of_a_sealed_store_is_blind_and_read_only_once_unlocked() {
        let dir = scratch("escrow-index-sealed");
        let path = dir.join("p1").join("messages.sqlite");
        let key = [0x42u8; SEAL_KEY_BYTES];
        let sealed = |key: Option<[u8; SEAL_KEY_BYTES]>| SqliteStoreOptions {
            sealed: true,
            key,
            busy_timeout_ms: None,
        };
        let mut store = SqliteMessageStore::open(&path, sealed(Some(key))).unwrap();
        let mut reply = msg("group:secret-desk", "c", 3, "reply");
        reply["replyTo"] = json!({"id": "x", "messageId": "b", "snippet": ""});
        let mut card = msg("group:secret-desk", "e", 4, "");
        card["card"] = json!({"kind": "escrow", "id": "esc_x"});
        store
            .put_messages(&[
                msg("secret-chat-c1", "a", 2, &market_frame("a")),
                msg("secret-chat-c1", "b", 1, "plain"),
                reply,
                card,
            ])
            .unwrap();
        assert_eq!(
            ids(store.get_escrow_block_messages("secret-chat-c1").unwrap()),
            vec!["a"]
        );
        assert_eq!(
            ids(store
                .get_escrow_block_messages("group:secret-desk")
                .unwrap()),
            vec!["e"]
        );
        let blinded: Vec<String> = {
            let mut stmt = store
                .conn
                .prepare("SELECT link_id FROM escrow_block_rows")
                .unwrap();
            let rows = stmt.query_map([], |r| r.get(0)).unwrap();
            rows.collect::<Result<_, _>>().unwrap()
        };
        assert_eq!(blinded.len(), 2);
        assert!(blinded.iter().all(|l| !l.contains("secret")), "{blinded:?}");

        store
            .conn
            .execute_batch("DELETE FROM meta WHERE name = 'escrow_block_index'")
            .unwrap();
        drop(store);
        store = SqliteMessageStore::open(&path, sealed(None)).unwrap();
        assert_eq!(
            store
                .get_escrow_block_messages("secret-chat-c1")
                .unwrap_err(),
            LOCKED_ERROR
        );
        store.unlock(&key).unwrap();
        assert_eq!(
            ids(store.get_escrow_block_messages("secret-chat-c1").unwrap()),
            vec!["a"]
        );
        drop(store);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_escrow_triggers_leave_a_batch_s_fts_segments_as_they_were() {
        // A write that fires the triggers opens a statement journal; FTS terms written between such writes are flushed at
        // each one. A store without the triggers (the build before them) is the yardstick.
        let dir = scratch("escrow-fts-bulk");
        let fts_rows = |with_triggers: bool| -> i64 {
            let path = dir
                .join(if with_triggers { "with" } else { "without" })
                .join("messages.sqlite");
            let mut store = SqliteMessageStore::open(&path, SqliteStoreOptions::default()).unwrap();
            if !with_triggers {
                store
                    .conn
                    .execute_batch(
                        "DROP TRIGGER escrow_block_inserted; DROP TRIGGER escrow_block_rewritten; DROP TRIGGER escrow_block_deleted;",
                    )
                    .unwrap();
            }
            let rows: Vec<Value> = (0..400).map(|i| filler("c_bulk", i)).collect();
            store.put_messages(&rows).unwrap();
            let edited: Vec<Value> = rows
                .iter()
                .map(|m| {
                    let mut m = m.clone();
                    m["text"] = json!(format!("{} edited", m["text"].as_str().unwrap()));
                    m
                })
                .collect();
            store.put_messages(&edited).unwrap();
            let found = store
                .search_messages(
                    "message 399 in c_bulk edited",
                    Some("c_bulk"),
                    None,
                    5,
                    None,
                    None,
                )
                .unwrap();
            assert_eq!(ids(found.messages), vec!["f_c_bulk_399"]);
            store
                .conn
                .query_row("SELECT count(*) FROM messages_fts_data", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(fts_rows(true), fts_rows(false));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn disk_usage_sums_every_profiles_sqlite_files_without_opening_them_and_shrinks_when_emptied() {
        // covers: settings.storage-used
        let dir = scratch("disk-usage");
        let manager = MessageStoreManager::new(dir.clone());
        assert_eq!(manager.disk_usage().unwrap(), 0, "no folder yet");
        assert!(!dir.exists(), "measuring never creates the folder");

        let rows: Vec<Value> = (0..500).map(|i| filler("c_main", i)).collect();
        manager.write("ghostly", &rows, false, None, false).unwrap();

        let key = [0x5au8; SEAL_KEY_BYTES];
        let key_b64 = URL_SAFE_NO_PAD.encode(key);
        manager
            .open_space(
                "ghostly_work",
                Some(true),
                Some(&key_b64),
                false,
                false,
                false,
            )
            .unwrap();
        let work_rows: Vec<Value> = (0..200).map(|i| filler("c_work", i)).collect();
        manager
            .write("ghostly_work", &work_rows, false, None, false)
            .unwrap();
        manager
            .open_space("ghostly_work", Some(true), None, false, true, false)
            .unwrap();

        // Hidden or invalid entries in the messages root are never counted.
        fs::write(dir.join(".hidden"), vec![1u8; 4096]).unwrap();

        let populated = manager.disk_usage().unwrap();
        assert!(populated > 200_000, "populated={populated}");

        // Deleting every chat in `ghostly` compacts its emptied SQLite store and truncates its WAL.
        manager.delete("ghostly", "c_main", None).unwrap();
        let after_main_cleared = manager.disk_usage().unwrap();
        assert!(
            after_main_cleared + 100_000 < populated,
            "after_main_cleared={after_main_cleared} populated={populated}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn deleting_a_chat_does_not_read_every_other_chats_rows() {
        // Whether the store became empty is one row's question: the pages SQLite reads to delete a small chat stay
        // about the same with 20,000 or 40,000 messages in other chats.
        fn pages_read(store: &SqliteMessageStore, reset: bool) -> i64 {
            let mut total = 0;
            for op in [
                rusqlite::ffi::SQLITE_DBSTATUS_CACHE_HIT,
                rusqlite::ffi::SQLITE_DBSTATUS_CACHE_MISS,
            ] {
                let (mut cur, mut high) = (0, 0);
                let rc = unsafe {
                    rusqlite::ffi::sqlite3_db_status(
                        store.conn.handle(),
                        op,
                        &mut cur,
                        &mut high,
                        reset as i32,
                    )
                };
                assert_eq!(rc, rusqlite::ffi::SQLITE_OK);
                total += cur as i64;
            }
            total
        }
        fn delete_pages(others: usize) -> i64 {
            let mut store =
                SqliteMessageStore::open_in_memory(SqliteStoreOptions::default()).unwrap();
            let rows: Vec<Value> = (0..others).map(|i| filler("c_big", i)).collect();
            for batch in rows.chunks(2_000) {
                store.put_messages(batch).unwrap();
            }
            let small: Vec<Value> = (0..3).map(|i| filler("c_small", i)).collect();
            store.put_messages(&small).unwrap();
            pages_read(&store, true);
            store.delete_messages_for_link("c_small").unwrap();
            let pages = pages_read(&store, false);
            assert!(store.has_message("c_big", "f_c_big_0").unwrap());
            pages
        }
        let many = delete_pages(20_000);
        let twice = delete_pages(40_000);
        assert!(twice < many + 40, "many={many} twice={twice}");
    }
}
