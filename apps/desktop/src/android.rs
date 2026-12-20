//! The Android host: what Desktop does with the system's processes and windows (an opener, the clipboard, a share
//! sheet, notifications, a save dialog), done through Android itself by the app's own Kotlin plugin
//! (`gen/android/app/src/main/java/tools/ghostly/app/GhostlyHostPlugin.kt`). Rust calls it; it calls back here
//! (`Java_tools_ghostly_app_GhostlyHostPlugin_received`) with what Android hands the app: a sign-in's deep link, a
//! share from another app, a tap on a notification, a network change, the call notification's Hang up.

use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
use tauri::{AppHandle, Emitter, Manager, Wry};

static HOST: OnceLock<PluginHandle<Wry>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();

/// The page hears of a share from another app by this event, then takes it (`incoming_share_take`).
const SHARE_EVENT: &str = "incoming-share";
/// As on macOS (notifications.rs): the page opens the chat of the notification tapped.
const OPEN_EVENT: &str = "notification-open";
const VISIBILITY_EVENT: &str = "app-visibility";
/// The call notification's Hang up (CallService.kt): the page ends the call that is on.
const HANG_UP_EVENT: &str = "call-hang-up";
/// A sign-in's answer came after Android ended the process that started it (`OidcState::not_taken`).
const OIDC_INTERRUPTED_EVENT: &str = "oidc-interrupted";
/// The composer's Camera was refused (CameraCapture.kt), "refused" or "blocked" (Android no longer asks): the file
/// input itself only sees a cancel.
const CAMERA_EVENT: &str = "camera-refused";

/// Registered before the app's own `setup`: the Kotlin half loads with it and may report an intent at once (the one
/// that started the app), so the app handle is kept first.
pub fn init() -> TauriPlugin<Wry> {
    Builder::new("ghostly-android")
        .setup(|app, api| {
            let _ = APP.set(app.clone());
            let handle = api.register_android_plugin("tools.ghostly.app", "GhostlyHostPlugin")?;
            let _ = HOST.set(handle);
            Ok(())
        })
        .build()
}

fn host() -> Result<&'static PluginHandle<Wry>, String> {
    HOST.get()
        .ok_or_else(|| "The Android host is not ready".into())
}

/// The Kotlin side runs on Android's main thread: a call from it would wait on itself.
fn on_main_thread() -> bool {
    // SAFETY: plain getters, no arguments. The main thread's id is the process's.
    unsafe { libc::gettid() == libc::getpid() }
}

/// One command of the Kotlin plugin, waited for. Its error is the plugin's message (written for people).
fn call<T: DeserializeOwned>(command: &str, payload: Value) -> Result<T, String> {
    if on_main_thread() {
        return Err("Not from Android's main thread".into());
    }
    host()?
        .run_mobile_plugin(command, payload)
        .map_err(|e| e.to_string())
}

async fn call_async<T: DeserializeOwned>(command: &str, payload: Value) -> Result<T, String> {
    host()?
        .run_mobile_plugin_async(command, payload)
        .await
        .map_err(|e| e.to_string())
}

/// Opens a URL with the app Android has for it (`ACTION_VIEW`): a browser, a maps app, a wallet. The callers checked
/// it (`commands::launch`). An error when no app takes it, such as a payment link with no wallet installed.
pub fn view(url: &str) -> Result<(), String> {
    let payload = json!({ "url": url });
    if on_main_thread() {
        // Never the case for a command today; should it be, the link still opens, and only a refusal goes unseen.
        std::thread::spawn(move || {
            if let Err(error) = call::<Value>("view", payload) {
                crate::diagnostics::log(&format!("opener: {error}"));
            }
        });
        return Ok(());
    }
    call::<Value>("view", payload).map(drop)
}

/// The system's share sheet with `text` (a link, an invite).
pub fn share_text(text: &str) -> Result<bool, String> {
    call::<Value>("share", json!({ "text": text })).map(|_| true)
}

#[derive(Deserialize)]
struct Clip {
    text: Option<String>,
}

/// The text on the clipboard, empty when there is none (or only a picture). Android 10 and up gives it only to the app
/// in front, which the app is when someone taps its paste button.
pub fn clipboard_text() -> Result<String, String> {
    Ok(call::<Clip>("clipboardRead", json!({}))?
        .text
        .unwrap_or_default())
}

/// Puts `text` on the clipboard marked sensitive (`ClipDescription.EXTRA_IS_SENSITIVE`): a secret the person copied.
pub async fn copy_secret(text: String) -> Result<(), String> {
    call_async::<Value>("clipboardWriteSecret", json!({ "text": text }))
        .await
        .map(drop)
}

#[derive(Deserialize)]
struct Permission {
    state: String,
}

/// "granted", "denied" or "default" (not asked yet). `request` asks (Android 13 and up: the POST_NOTIFICATIONS
/// prompt), which the page does only from the person's own switch in Settings.
pub async fn notification_permission(request: bool) -> Result<String, String> {
    Ok(
        call_async::<Permission>("notificationPermission", json!({ "request": request }))
            .await?
            .state,
    )
}

/// A notification with the page's text, silent (the page plays its own sound). A tap opens the app and the page
/// hears `notification-open` with `id`, which names the chat only inside the page.
pub async fn notify(id: &str, body: &str) -> Result<(), String> {
    call_async::<Value>("notify", json!({ "id": id, "body": body }))
        .await
        .map(drop)
}

/// Takes away the notification posted as `id`, if it is still there.
pub async fn cancel_notification(id: &str) -> Result<(), String> {
    call_async::<Value>("cancelNotification", json!({ "id": id }))
        .await
        .map(drop)
}

/// Takes away every message notification still there but those posted as `keep` (the page knows their chats).
pub async fn cancel_notifications(keep: &[String]) -> Result<(), String> {
    call_async::<Value>("cancelNotifications", json!({ "keep": keep }))
        .await
        .map(drop)
}

/// The app's page in the system's notification settings.
pub fn open_notification_settings() -> Result<(), String> {
    call::<Value>("openNotificationSettings", json!({})).map(drop)
}

/// The app's own page in the system's settings (its permissions: a camera Android no longer asks for).
pub fn open_app_settings() -> Result<(), String> {
    call::<Value>("openAppSettings", json!({})).map(drop)
}

#[derive(Deserialize)]
struct Saved {
    saved: bool,
}

/// Saves a copy of `path` where the person picks, through Android's own document picker (Downloads, a cloud drive):
/// false when they cancelled.
pub async fn save_file(path: PathBuf, name: &str) -> Result<bool, String> {
    let path = path.to_str().ok_or("Unreadable file path")?.to_string();
    Ok(
        call_async::<Saved>("saveFile", json!({ "path": path, "name": name }))
            .await?
            .saved,
    )
}

/// The page read a share's copies, at `paths`: the Kotlin side removes their share's folder from the app's cache.
pub async fn share_done(paths: Vec<PathBuf>) -> Result<(), String> {
    let paths: Vec<&str> = paths.iter().filter_map(|path| path.to_str()).collect();
    if paths.is_empty() {
        return Ok(());
    }
    call_async::<Value>("shareDone", json!({ "paths": paths }))
        .await
        .map(drop)
}

#[derive(Deserialize)]
struct Held {
    held: bool,
}

/// Holds the transfer service (`on`) while files move, so they go on with the app out of sight, or stops it: whether
/// it runs now.
pub fn keep_awake(on: bool) -> Result<bool, String> {
    Ok(call::<Held>("keepAwake", json!({ "on": on }))?.held)
}

/// Holds the connection service (`on`) so chats and groups stay connected with the app out of sight, or lets it go;
/// `links`: whether any link is up now (its wake lock).
pub fn connection_service(
    on: bool,
    links: bool,
) -> Result<crate::commands::ConnectionHeld, String> {
    call("connectionService", json!({ "on": on, "links": links }))
}

/// Holds the call service while a call is on (`call`: who it is with, whether it sends the camera's picture), so it
/// goes on with the app out of sight, or stops it (`None`): whether this start went through with the microphone kept.
pub fn call_service(on_call: Option<(String, bool)>) -> Result<bool, String> {
    let payload = match on_call {
        Some((name, video)) => json!({ "on": true, "name": name, "video": video }),
        None => json!({ "on": false }),
    };
    Ok(call::<Held>("callService", payload)?.held)
}

/// The system bars around the page take its background colour, and light or dark icons to go on it.
pub fn system_bars(color: u32, dark: bool) -> Result<(), String> {
    call::<Value>("systemBars", json!({ "color": color, "dark": dark })).map(drop)
}

/// The app switcher keeps no picture of the app (`on`, the app lock is on), or takes one again.
pub fn hide_from_switcher(on: bool) -> Result<(), String> {
    call::<Value>("hideFromSwitcher", json!({ "on": on })).map(drop)
}

pub use crate::android_share::{Incoming, Shared};

/// The latest notification tapped, until the page takes it (`native_notification_tap`): the tap that starts the app
/// comes before the page listens for `notification-open`.
#[derive(Default)]
pub struct NotificationTap(Mutex<Option<String>>);

impl NotificationTap {
    pub fn take(&self) -> Option<String> {
        self.0.lock().unwrap().take()
    }
}

fn received(kind: &str, value: String) {
    let Some(app) = APP.get() else {
        return;
    };
    let recheck = crate::android_network::recheck(kind, &value);
    if recheck.pkarr {
        app.state::<crate::commands::AppState>()
            .pkarr
            .network_changed();
    }
    if recheck.iroh {
        // Android denies Iroh's netwatch the routing table, so it may not see a new network itself: every endpoint is told.
        let transports = app
            .state::<crate::paired_transport::TransportState>()
            .inner()
            .clone();
        let why = value.clone();
        tauri::async_runtime::spawn(async move {
            let count = transports.network_changed().await;
            crate::diagnostics::log(&format!(
                "network: changed ({why}), {count} Iroh endpoints told"
            ));
        });
    }
    match kind {
        "oidc" => {
            let state = app.state::<crate::oidc::OidcState>();
            match crate::oidc::deep_link_answer(&value) {
                Some(answer) if state.answer(&answer) => {}
                // Android ended the process that asked while the browser was in front: the page says so.
                Some(answer) if state.not_taken(&answer) => {
                    crate::diagnostics::log("oidc: the sign-in this answers was interrupted");
                    let _ = app.emit_to("main", OIDC_INTERRUPTED_EVENT, ());
                }
                Some(_) => {
                    crate::diagnostics::log("oidc: a sign-in answer nobody waits for, dropped")
                }
                None => crate::diagnostics::log("oidc: not a sign-in link, dropped"),
            }
        }
        "notification" => {
            *app.state::<NotificationTap>().0.lock().unwrap() = Some(value.clone());
            let _ = app.emit_to("main", OPEN_EVENT, value);
        }
        // The activity stopped ("hidden") or came back ("visible"): Android's WebView never changes the page's own
        // visibility, so the page keeps this one (apps/ui/src/desktop/android.ts `followAppVisibility`).
        "visibility" => {
            let _ = app.emit_to("main", VISIBILITY_EVENT, value);
        }
        "call" => {
            let _ = app.emit_to("main", HANG_UP_EVENT, ());
        }
        "camera" => {
            let _ = app.emit_to("main", CAMERA_EVENT, value);
        }
        "share" => match serde_json::from_str::<Shared>(&value) {
            Ok(shared) => {
                app.state::<Incoming>().put(shared);
                let _ = app.emit_to("main", SHARE_EVENT, ());
            }
            Err(error) => crate::diagnostics::log(&format!("share: unreadable ({error})")),
        },
        // A new network, or the activity back in front: looked at above (`android_network::recheck`).
        _ => {}
    }
}

/// Kotlin's `external fun received(kind: String, value: String)`. On Android's main thread: what it starts runs
/// elsewhere, and nothing here calls back into Kotlin.
#[no_mangle]
pub extern "system" fn Java_tools_ghostly_app_GhostlyHostPlugin_received<'local>(
    mut env: jni::EnvUnowned<'local>,
    _this: jni::objects::JObject<'local>,
    kind: jni::objects::JString<'local>,
    value: jni::objects::JString<'local>,
) {
    // A panic must never cross into the JVM: `with_env` catches it, and a string that cannot be read is dropped.
    let _ = env
        .with_env(|env| -> jni::errors::Result<()> {
            let (kind, value) = (kind.try_to_string(env)?, value.try_to_string(env)?);
            received(&kind, value);
            Ok(())
        })
        .into_outcome();
}
