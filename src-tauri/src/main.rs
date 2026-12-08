#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod auto_auth;
mod commands;
mod etrade;
mod keylo;
mod models;
mod oauth;
mod quote_stream;
mod storage;

use commands::PendingRequest;
use std::sync::Mutex;
use storage::Storage;

pub struct AppState {
    pub storage: Mutex<Storage>,
    /// In-flight OAuth request token between start/complete authorization.
    pub pending: Mutex<Option<PendingRequest>>,
    /// E*TRADE consumer key/secret, read from Keylo by `load_api_keys` and held
    /// only in memory. None until loaded (or if none are set up yet).
    pub consumer: Mutex<Option<keylo::ApiKeys>>,
    /// E*TRADE web login, when the app was launched through `keylo run`.
    /// Otherwise None, and sign-in reads it from Keylo on demand.
    pub login: Mutex<Option<keylo::WebLogin>>,
}

/// Append panics to `{data_dir}/Doughjo/crash.log` so release builds
/// (windowed, no console) leave a trace of what killed the process.
fn install_panic_logger() {
    use std::io::Write;
    let prev = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let dir = storage::app_data_dir();
        let _ = std::fs::create_dir_all(&dir);
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_string());
        let msg = info
            .payload()
            .downcast_ref::<&str>()
            .map(|s| s.to_string())
            .or_else(|| info.payload().downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "<non-string panic payload>".to_string());
        let backtrace = std::backtrace::Backtrace::force_capture();
        let now = chrono::Local::now().to_rfc3339();
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("crash.log"))
        {
            let _ = writeln!(
                f,
                "\n===== PANIC {now} =====\nlocation: {location}\nmessage: {msg}\nbacktrace:\n{backtrace}"
            );
        }
        prev(info);
    }));
}

fn main() {
    install_panic_logger();
    // Before anything else runs: take (and scrub) secrets from `keylo run`.
    let (env_api, env_login) = keylo::take_from_env();
    // Started without them (a shortcut, an update's restart)? Go through Keylo.
    keylo::relaunch_through_keylo(env_api.is_some() && env_login.is_some());

    let storage = Storage::open().expect("failed to open storage DB");
    let state = AppState {
        storage: Mutex::new(storage),
        pending: Mutex::new(None),
        consumer: Mutex::new(env_api),
        login: Mutex::new(env_login),
    };

    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(state)
        .invoke_handler(tauri::generate_handler![
            commands::get_auth_status,
            commands::save_credentials,
            commands::start_authorization,
            commands::complete_authorization,
            commands::auto_authorize,
            commands::get_keylo_login,
            commands::load_api_keys,
            commands::check_keylo_setup,
            commands::get_keylo_api,
            commands::get_data_dir,
            commands::set_keylo_login,
            commands::disconnect,
            commands::list_accounts,
            commands::fetch_transactions,
            commands::load_cached_transactions,
            commands::sync_transactions,
            commands::import_transactions,
            commands::delete_transaction,
            commands::update_transaction,
            commands::get_quote,
            commands::get_quotes,
            commands::get_portfolio,
            commands::get_balance,
            commands::write_text_file,
            commands::read_text_file,
            commands::list_watchlists,
            commands::create_watchlist,
            commands::delete_watchlist,
            commands::add_watchlist_symbol,
            commands::remove_watchlist_symbol,
            quote_stream::quote_stream,
            quote_stream::quote_stream_symbols,
            quote_stream::quote_stream_stop,
            quote_stream::quote_stream_interval_ms,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
