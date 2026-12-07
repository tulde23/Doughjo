//! Live quotes as a push stream.
//!
//! Replaces the frontend's 15s `setInterval`: a background task fetches quotes on
//! an interval and pushes each batch to the webview over a Tauri `Channel`.
//! E*TRADE has no streaming/websocket quote API, so a poll still exists — it just
//! lives server-side, which means one timer instead of a browser loop, no wasted
//! render when a tick fails, and token renewal handled next to the fetch.
//!
//! The symbol set lives behind an `Arc<Mutex<…>>` the running loop reads each
//! tick, so adding a watchlist symbol or loading more transactions swaps what is
//! quoted without tearing the stream down and starting a new one.
//!
//! Modeled on go-logviewer's `log_tail.rs` (same registry / id / stop shape).

use crate::commands::{clear_active_token, is_auth_error, read_credentials, try_renew, AUTH_EXPIRED};
use crate::etrade;
use crate::models::Quote;
use crate::AppState;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};

/// Re-quote cadence — the 15s the frontend timer used.
const INTERVAL_MS: u64 = 15_000;

struct Stream {
    handle: tauri::async_runtime::JoinHandle<()>,
    /// Read at the top of every tick; swapped by `quote_stream_symbols`.
    symbols: Arc<Mutex<Vec<String>>>,
}

/// Streams in flight, keyed by id, so `quote_stream_stop` can abort the loop.
static STREAMS: OnceLock<Mutex<HashMap<u64, Stream>>> = OnceLock::new();
static NEXT_ID: OnceLock<Mutex<u64>> = OnceLock::new();

fn streams() -> &'static Mutex<HashMap<u64, Stream>> {
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn next_id() -> u64 {
    let cell = NEXT_ID.get_or_init(|| Mutex::new(1));
    let mut g = cell.lock().unwrap();
    let id = *g;
    *g += 1;
    id
}

/// Trimmed, upper-cased and de-duplicated, matching how quotes are keyed in the UI.
fn normalize(symbols: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(symbols.len());
    for s in symbols {
        let s = s.trim().to_uppercase();
        if !s.is_empty() && !out.contains(&s) {
            out.push(s);
        }
    }
    out
}

/// Streamed quote event over the stream's `Channel`.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "event", content = "data")]
pub enum QuoteEvent {
    /// A fresh batch — only the symbols E*TRADE actually returned.
    Quotes { quotes: Vec<Quote> },
    /// A fetch failure. Transient ones (network, rate limit) leave the stream
    /// running; an `AUTH_EXPIRED` message means the token was rejected and the
    /// loop has stopped, so the frontend should route to reconnect.
    Error { message: String },
}

/// What the loop should do after a tick.
enum Tick {
    Continue,
    Stop,
}

async fn tick(app: &AppHandle, batch: &[String], channel: &Channel<QuoteEvent>) -> Tick {
    // Credentials are re-read every tick — so a reconnect mid-stream is picked up
    // — and the storage guard is dropped before any await (it isn't Send).
    let creds = {
        let state = app.state::<AppState>();
        read_credentials(&state)
    };
    let creds = match creds {
        Ok(c) => c,
        // Nothing to retry with; end the stream rather than spin on it.
        Err(message) => {
            let _ = channel.send(QuoteEvent::Error { message });
            return Tick::Stop;
        }
    };

    match etrade::get_quotes(&creds, batch).await {
        Ok(quotes) => {
            let _ = channel.send(QuoteEvent::Quotes { quotes });
            Tick::Continue
        }
        // Same renew-then-retry the one-shot quote commands do.
        Err(e) if is_auth_error(&e.to_string()) => {
            if try_renew(&creds).await {
                if let Ok(quotes) = etrade::get_quotes(&creds, batch).await {
                    let _ = channel.send(QuoteEvent::Quotes { quotes });
                    return Tick::Continue;
                }
            }
            {
                let state = app.state::<AppState>();
                clear_active_token(&state);
            }
            let _ = channel.send(QuoteEvent::Error { message: AUTH_EXPIRED.to_string() });
            Tick::Stop
        }
        Err(e) => {
            let _ = channel.send(QuoteEvent::Error { message: e.to_string() });
            Tick::Continue
        }
    }
}

/// Start streaming quotes. Pushes a first batch immediately, then every 15s.
/// Returns a stream id for `quote_stream_symbols` / `quote_stream_stop`.
#[tauri::command]
pub fn quote_stream(
    app: AppHandle,
    symbols: Vec<String>,
    channel: Channel<QuoteEvent>,
) -> Result<u64, String> {
    let id = next_id();
    let shared = Arc::new(Mutex::new(normalize(symbols)));
    let syms = shared.clone();
    // `tauri::async_runtime::spawn`, not `tokio::spawn`: this command is sync, so
    // Tauri runs it on a plain thread with no Tokio reactor entered and a bare
    // tokio::spawn panics ("there is no reactor running"). Tauri's helper resolves
    // its own managed runtime — which IS Tokio, so `sleep` in the loop is fine.
    let handle = tauri::async_runtime::spawn(async move {
        loop {
            let batch = { syms.lock().unwrap().clone() };
            // An empty set just idles — the frontend may have no symbols yet.
            if !batch.is_empty() {
                if let Tick::Stop = tick(&app, &batch, &channel).await {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(INTERVAL_MS)).await;
        }
    });
    streams().lock().unwrap().insert(id, Stream { handle, symbols: shared });
    Ok(id)
}

/// The push cadence, so the UI can report how often quotes refresh without
/// duplicating `INTERVAL_MS` on the JS side where the two could drift apart.
#[tauri::command]
pub fn quote_stream_interval_ms() -> u64 {
    INTERVAL_MS
}

/// Replace what a running stream quotes, without restarting it. Unknown ids are
/// ignored — the stream may already have stopped.
#[tauri::command]
pub fn quote_stream_symbols(id: u64, symbols: Vec<String>) {
    if let Some(stream) = streams().lock().unwrap().get(&id) {
        *stream.symbols.lock().unwrap() = normalize(symbols);
    }
}

/// Stop and drop a stream.
#[tauri::command]
pub fn quote_stream_stop(id: u64) {
    if let Some(stream) = streams().lock().unwrap().remove(&id) {
        stream.handle.abort();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression test for the crash this module shipped with: `quote_stream` is a
    /// sync command, so Tauri runs it on a thread with no Tokio reactor entered
    /// and `tokio::spawn` aborted the process with "there is no reactor running".
    /// This spawns from a bare test thread — no runtime in scope — and requires
    /// both the spawn and an `await` inside the task to work.
    #[test]
    fn spawns_a_sleeping_task_with_no_tokio_context_entered() {
        let ran = Arc::new(Mutex::new(false));
        let flag = ran.clone();
        let handle = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(10)).await;
            *flag.lock().unwrap() = true;
        });
        // Poll rather than sleeping a fixed slug of time on a loaded machine.
        for _ in 0..100 {
            if *ran.lock().unwrap() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(*ran.lock().unwrap(), "spawned task never ran");
        handle.abort();
    }

    #[test]
    fn normalize_trims_uppercases_and_dedupes() {
        let out = normalize(vec![
            " asml ".into(),
            "ASML".into(),
            "".into(),
            "  ".into(),
            "nvda".into(),
        ]);
        assert_eq!(out, vec!["ASML".to_string(), "NVDA".to_string()]);
    }
}
