//! Bounds post-message IPC bodies on every window other than `main` before Tauri parses them.
//!
//! Tauri's `wry` runtime attaches an `ipc` script message handler to every webview it builds and parses the
//! full JSON body into a `serde_json::Value` before any capability or command sees it; on Linux and macOS that
//! runs on the UI thread every window shares. Installed apps (`app-*`) must post because their CSP and content
//! rules block the `ipc:` scheme, while a contact's app (`svc-*`) and the origin cleaner (`forget-*`) may call no
//! command at all.
//!
//! When a webview becomes ready (`guard`):
//! - `main` (`message_limit` is `None`) keeps Tauri's own `ipc` handler untouched.
//! - On macOS and Linux, every other webview replaces `wry`'s `ipc` handler on its user content controller with
//!   one that drops any non-string or UTF-8 body past `app_sandbox::message_limit(label)` unread, and forwards
//!   smaller bodies through `Webview::on_message`.
//! - On Windows, installed apps do not open (`app_sandbox::WINDOWS_REFUSAL`) and `ipc-protocol.js` uses
//!   `http://ipc.localhost` first, so WebView2's `IsWebMessageEnabled` is switched off on non-`main` webviews.

use std::collections::HashMap;

use serde::Deserialize;
use serde_json::value::RawValue;
use tauri::http::header::{HeaderName, HeaderValue};
use tauri::http::HeaderMap;
use tauri::ipc::{CallbackFn, InvokeError, InvokeResponse, InvokeResponseBody};
use tauri::plugin::{Builder, TauriPlugin};
use tauri::webview::InvokeRequest;
use tauri::{Manager, Runtime, Webview};
use url::Url;

#[cfg(any(target_os = "macos", target_os = "linux"))]
type Forward = Box<dyn Fn(&str, &str) + Send>;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct RequestOptions {
    #[serde(default)]
    headers: HashMap<String, String>,
}

#[derive(Deserialize)]
struct Message {
    cmd: String,
    callback: CallbackFn,
    error: CallbackFn,
    payload: serde_json::Value,
    options: Option<RequestOptions>,
    #[serde(rename = "__TAURI_INVOKE_KEY__")]
    invoke_key: String,
}

/// Replaces `wry`'s unbounded post-message IPC handler on every non-`main` webview as soon as Tauri creates it.
pub fn guard<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("post-message-ipc-limit")
        .on_webview_ready(|webview| install(&webview))
        .build()
}

/// Installs the post-message byte limit for `webview` when `app_sandbox::message_limit` bounds its label.
pub fn install<R: Runtime>(webview: &Webview<R>) {
    let Some(max) = crate::app_sandbox::message_limit(webview.label()) else {
        return;
    };
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    let forward: Forward = {
        let app = webview.app_handle().clone();
        let label = webview.label().to_string();
        Box::new(move |url, body| {
            if let Some(target) = app.get_webview_window(&label) {
                let _ = deliver(target.as_ref().clone(), max, url, body);
            }
        })
    };
    #[cfg(target_os = "macos")]
    let _ = webview.with_webview(move |platform| unsafe {
        macos::install(platform.inner(), max, forward);
    });
    #[cfg(target_os = "linux")]
    let _ = webview.with_webview(move |platform| {
        linux::install(platform.inner(), max, forward);
    });
    #[cfg(windows)]
    {
        let _ = max;
        let _ = webview.with_webview(|platform| {
            windows::disable_post_message(platform.controller());
        });
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    let _ = max;
}

/// Delivers a post-message IPC `body` to `webview` if `body.len() <= max`; drops larger bodies unread (`false`).
#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
pub(crate) fn deliver<R: Runtime>(webview: Webview<R>, max: usize, url: &str, body: &str) -> bool {
    deliver_with(webview, max, url, body, |webview, script| {
        let _ = webview.eval(script);
    })
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
fn deliver_with<R: Runtime>(
    webview: Webview<R>,
    max: usize,
    url: &str,
    body: &str,
    eval: impl FnOnce(&Webview<R>, String) + Send + 'static,
) -> bool {
    if body.len() > max {
        return false;
    }
    let Ok(url) = Url::parse(url) else {
        return false;
    };
    let message: Message = match serde_json::from_str(body) {
        Ok(message) => message,
        Err(e) => {
            eval(&webview, console_error(&e.to_string()));
            return true;
        }
    };
    let options = message.options.unwrap_or_default();
    let mut headers = HeaderMap::new();
    for (key, value) in options.headers {
        let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(key.as_bytes()),
            HeaderValue::from_str(&value),
        ) else {
            eval(
                &webview,
                console_error(&format!("invalid header `{key}` `{value}`")),
            );
            return true;
        };
        headers.insert(name, val);
    }
    let request = InvokeRequest {
        cmd: message.cmd,
        callback: message.callback,
        error: message.error,
        url,
        body: message.payload.into(),
        headers,
        invoke_key: message.invoke_key,
    };
    webview.on_message(
        request,
        Box::new(move |webview, _cmd, response, callback, error| {
            eval(&webview, format_response(response, callback, error));
        }),
    );
    true
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
fn console_error(message: &str) -> String {
    format!(
        "console.error({})",
        serde_json::Value::String(message.to_string())
    )
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
fn js_literal(json: &str) -> String {
    json.replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
fn run_callback(id: CallbackFn, js: &str) -> String {
    format!("window.__TAURI_INTERNALS__.runCallback({}, {js})", id.0)
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
fn run_error(error: CallbackFn, message: &str) -> String {
    let quoted = serde_json::to_string(message).unwrap_or_else(|_| "\"failed\"".to_string());
    run_callback(error, &js_literal(&quoted))
}

#[cfg_attr(
    not(any(target_os = "macos", target_os = "linux", test)),
    allow(dead_code)
)]
fn format_response(response: InvokeResponse, callback: CallbackFn, error: CallbackFn) -> String {
    match response {
        InvokeResponse::Ok(InvokeResponseBody::Json(json)) => {
            match serde_json::from_str::<Box<RawValue>>(&json) {
                Ok(raw) => run_callback(callback, &js_literal(raw.get())),
                Err(e) => run_error(error, &e.to_string()),
            }
        }
        InvokeResponse::Ok(InvokeResponseBody::Raw(bytes)) => match serde_json::to_string(&bytes) {
            Ok(json) => run_callback(callback, &json),
            Err(e) => run_error(error, &e.to_string()),
        },
        InvokeResponse::Err(InvokeError(value)) => match serde_json::to_string(&value) {
            Ok(json) => run_callback(error, &js_literal(&json)),
            Err(e) => run_error(error, &e.to_string()),
        },
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use std::ffi::CStr;
    use std::panic::AssertUnwindSafe;

    use objc2::rc::Retained;
    use objc2::runtime::{AnyObject, NSObject, ProtocolObject};
    use objc2::{define_class, msg_send, DeclaredClass, MainThreadOnly};
    use objc2_foundation::{ns_string, MainThreadMarker, NSObjectProtocol, NSString};
    use objc2_web_kit::{
        WKScriptMessage, WKScriptMessageHandler, WKUserContentController, WKWebViewConfiguration,
    };

    pub struct IpcHandlerIvars {
        max: usize,
        forward: super::Forward,
    }

    define_class!(
        #[unsafe(super(NSObject))]
        #[thread_kind = MainThreadOnly]
        #[ivars = IpcHandlerIvars]
        pub struct BoundedIpcHandler;

        unsafe impl NSObjectProtocol for BoundedIpcHandler {}

        unsafe impl WKScriptMessageHandler for BoundedIpcHandler {
            #[unsafe(method(userContentController:didReceiveScriptMessage:))]
            fn did_receive(&self, _controller: &WKUserContentController, msg: &WKScriptMessage) {
                unsafe {
                    let Ok(body) = msg.body().downcast::<NSString>() else {
                        return;
                    };
                    let ivars = self.ivars();
                    let Some(body) = utf8_within_limit(&body, ivars.max) else {
                        return;
                    };
                    let frame_info = msg.frameInfo();
                    let Some(url) = frame_info.request().URL().and_then(|u| u.absoluteString())
                    else {
                        return;
                    };
                    let url_ptr = url.UTF8String();
                    if url_ptr.is_null() {
                        return;
                    }
                    if let Ok(url) = CStr::from_ptr(url_ptr).to_str() {
                        (ivars.forward)(url, &body);
                    }
                }
            }
        }
    );

    /// Returns `ns_str` as UTF-8 only when its UTF-8 byte length is at most `max`. Rejects strings with more than
    /// `max` UTF-16 code units (`NSString::length`, O(1)) before WebKit allocates or scans a UTF-8 buffer.
    pub(super) fn utf8_within_limit(ns_str: &NSString, max: usize) -> Option<String> {
        if ns_str.length() > max {
            return None;
        }
        let ptr = ns_str.UTF8String();
        if ptr.is_null() {
            return None;
        }
        let text = unsafe { CStr::from_ptr(ptr) }.to_str().ok()?;
        (text.len() <= max).then(|| text.to_owned())
    }

    pub unsafe fn install(webview: *mut std::ffi::c_void, max: usize, forward: super::Forward) {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let Some(webview) = (webview as *mut AnyObject).as_ref() else {
            return;
        };
        let config: Option<Retained<WKWebViewConfiguration>> = msg_send![webview, configuration];
        let Some(config) = config else {
            return;
        };
        let controller = config.userContentController();
        let handler = mtm
            .alloc::<BoundedIpcHandler>()
            .set_ivars(IpcHandlerIvars { max, forward });
        let handler: Retained<BoundedIpcHandler> = msg_send![super(handler), init];
        let proto = ProtocolObject::from_ref(&*handler);
        let _ = objc2::exception::catch(AssertUnwindSafe(|| {
            controller.removeScriptMessageHandlerForName(ns_string!("ipc"));
            controller.addScriptMessageHandler_name(proto, ns_string!("ipc"));
        }));
    }
}

#[cfg(target_os = "linux")]
mod linux {
    use std::ffi::CStr;

    use javascriptcore::ValueExt;
    use webkit2gtk::glib::gobject_ffi;
    use webkit2gtk::glib::prelude::{IsA, ObjectExt};
    use webkit2gtk::glib::translate::{IntoGlib, ToGlibPtr};
    use webkit2gtk::{glib, UserContentManagerExt, WebViewExt};

    /// Disconnects every handler for `signal` on `object` (both detailed and undetailed) and returns how many
    /// were removed.
    ///
    /// Uses `g_signal_handler_find` + `g_signal_handler_disconnect` rather than
    /// `g_signal_handlers_disconnect_matched`: GLib before 2.74 (Ubuntu 22.04 LTS ships 2.72) rejects
    /// `G_SIGNAL_MATCH_ID` without `CLOSURE | FUNC | DATA` in `disconnect_matched` and returns 0, leaving `wry`'s
    /// handler attached so every IPC post runs twice and oversized bodies still reach `wry`.
    pub(super) fn disconnect_all(object: &impl IsA<glib::Object>, signal: &CStr) -> usize {
        unsafe {
            let signal_id =
                gobject_ffi::g_signal_lookup(signal.as_ptr(), object.type_().into_glib());
            if signal_id == 0 {
                return 0;
            }
            let obj: *mut gobject_ffi::GObject = object.as_ref().to_glib_none().0;
            let mut removed = 0;
            let mut last_id = 0;
            loop {
                let handler_id = gobject_ffi::g_signal_handler_find(
                    obj,
                    gobject_ffi::G_SIGNAL_MATCH_ID,
                    signal_id,
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                if handler_id == 0 || handler_id == last_id {
                    break;
                }
                last_id = handler_id;
                gobject_ffi::g_signal_handler_disconnect(obj, handler_id);
                removed += 1;
            }
            removed
        }
    }

    pub fn install(webview: webkit2gtk::WebView, max: usize, forward: super::Forward) {
        let Some(manager) = webview.user_content_manager() else {
            return;
        };
        disconnect_all(&manager, c"script-message-received");
        let weak = webview.downgrade();
        manager.connect_script_message_received(Some("ipc"), move |_, msg| {
            let Some(js) = msg.js_value() else {
                return;
            };
            if !js.is_string() {
                return;
            }
            let body = js.to_str();
            if body.len() > max {
                return;
            }
            let Some(webview) = weak.upgrade() else {
                return;
            };
            let uri = webview.uri().map(|u| u.to_string()).unwrap_or_default();
            forward(&uri, body.as_str());
        });
    }
}

#[cfg(windows)]
mod windows {
    use webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller;

    /// Installed apps do not open on Windows (`app_sandbox::WINDOWS_REFUSAL`), and every other non-`main`
    /// window (`svc-*`) calls no Tauri command: WebView2's `postMessage` is switched off in the renderer so an
    /// untrusted page cannot hand `wry`'s `WebMessageReceived` handler an unbounded string.
    pub fn disable_post_message(controller: ICoreWebView2Controller) {
        unsafe {
            let Ok(core) = controller.CoreWebView2() else {
                return;
            };
            let Ok(settings) = core.Settings() else {
                return;
            };
            let _ = settings.SetIsWebMessageEnabled(false);
        }
    }
}

#[cfg(test)]
mod tests {
    // covers: apps.desktop-sandbox
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::sync::Arc;
    use std::time::Duration;
    use tauri::test::{mock_builder, MockRuntime, INVOKE_KEY};
    use tauri::{WebviewUrl, WebviewWindowBuilder};

    fn test_app(calls: Arc<AtomicUsize>) -> tauri::App<MockRuntime> {
        #[tauri::command]
        async fn app_broker(
            calls: tauri::State<'_, Arc<AtomicUsize>>,
            request: serde_json::Value,
        ) -> Result<tauri::ipc::Response, String> {
            calls.fetch_add(1, Ordering::SeqCst);
            let kind = request
                .get("type")
                .and_then(serde_json::Value::as_str)
                .unwrap_or("none");
            let text = serde_json::to_string(&serde_json::json!({ "ok": true, "kind": kind }))
                .and_then(|inner| serde_json::to_string(&inner))
                .unwrap();
            Ok(tauri::ipc::Response::new(text))
        }

        #[tauri::command]
        fn generate_enc_key(calls: tauri::State<'_, Arc<AtomicUsize>>) -> String {
            calls.fetch_add(1, Ordering::SeqCst);
            "secret".into()
        }

        mock_builder()
            .plugin(guard())
            .register_uri_scheme_protocol(crate::app_sandbox::SCHEME, |_, _| {
                tauri::http::Response::new(Vec::new())
            })
            .register_uri_scheme_protocol(crate::viewer::SCHEME, |_, _| {
                tauri::http::Response::new(Vec::new())
            })
            .manage(calls)
            .invoke_handler(crate::only_main(tauri::generate_handler![
                app_broker,
                generate_enc_key
            ]))
            .build(tauri::generate_context!(test = true))
            .expect("mock app")
    }

    #[test]
    fn run_installs_the_post_message_guard_plugin() {
        let run = include_str!("lib.rs");
        let run = &run[run.find("pub fn run()").unwrap()..];
        let run = &run[..run.find("\n}\n").unwrap()];
        assert!(run.contains(".plugin(ipc_limit::guard())"));
    }

    #[test]
    fn cargo_lock_resolves_tauri_from_crates_io_without_vendoring() {
        let workspace = include_str!("../../../Cargo.toml");
        assert!(!workspace.contains("[patch.crates-io]"));
        assert!(!workspace.contains("vendor/tauri"));
        let lock = include_str!("../../../Cargo.lock");
        let entry = lock
            .split("\n[[package]]\n")
            .find(|pkg| pkg.starts_with("name = \"tauri\"\n"))
            .expect("tauri in Cargo.lock");
        assert!(
            entry.contains("source = \"registry+https://github.com/rust-lang/crates.io-index\""),
            "tauri must come from crates.io:\n{entry}"
        );
        assert!(
            entry.contains("checksum = \""),
            "tauri must carry a crates.io checksum:\n{entry}"
        );
    }

    #[test]
    fn drops_oversized_app_messages_before_parsing_and_delivers_valid_ones() {
        let calls = Arc::new(AtomicUsize::new(0));
        let app = test_app(calls.clone());
        let url = format!("{}://localhost/", crate::app_sandbox::SCHEME);
        let window = WebviewWindowBuilder::new(
            &app,
            "app-0123456789abcdef",
            WebviewUrl::CustomProtocol(url.parse().unwrap()),
        )
        .build()
        .unwrap();
        let webview = window.as_ref().clone();
        let limit = crate::app_sandbox::message_limit(window.label()).unwrap();

        // Malformed JSON past the byte limit is dropped before serde_json sees it: neither parsed nor logged.
        let oversized = "[".repeat(limit + 1);
        let (tx, rx) = mpsc::channel();
        assert!(!deliver_with(
            webview.clone(),
            limit,
            &url,
            &oversized,
            move |_, script| {
                let _ = tx.send(script);
            }
        ));
        assert!(rx.try_recv().is_err());
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Within the byte limit, app_broker runs and evaluates runCallback with the double-encoded JSON string.
        let ok_body = serde_json::json!({
            "cmd": "app_broker",
            "callback": 41,
            "error": 42,
            "payload": { "request": { "type": "start" } },
            "options": { "headers": {}, "customProtocolIpcBlocked": true },
            "__TAURI_INVOKE_KEY__": INVOKE_KEY,
        })
        .to_string();
        assert!(ok_body.len() <= limit);
        let (tx, rx) = mpsc::channel();
        assert!(deliver_with(
            webview,
            limit,
            &url,
            &ok_body,
            move |_, script| {
                let _ = tx.send(script);
            }
        ));
        let script = rx.recv_timeout(Duration::from_secs(2)).expect("callback");
        assert_eq!(
            script,
            r#"window.__TAURI_INTERNALS__.runCallback(41, "{\"kind\":\"start\",\"ok\":true}")"#
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn non_app_windows_refuse_small_calls_and_drop_anything_past_other_limit() {
        let calls = Arc::new(AtomicUsize::new(0));
        let app = test_app(calls.clone());
        let url = format!("{}://atlas.peer/", crate::viewer::SCHEME);
        let window = WebviewWindowBuilder::new(
            &app,
            "svc-1",
            WebviewUrl::CustomProtocol(url.parse().unwrap()),
        )
        .build()
        .unwrap();
        let webview = window.as_ref().clone();
        let limit = crate::app_sandbox::message_limit(window.label()).unwrap();

        let oversized = serde_json::json!({
            "cmd": "generate_enc_key",
            "callback": 7,
            "error": 8,
            "payload": { "pad": "x".repeat(limit) },
            "__TAURI_INVOKE_KEY__": INVOKE_KEY,
        })
        .to_string();
        assert!(!deliver(webview.clone(), limit, &url, &oversized));
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        let small = serde_json::json!({
            "cmd": "generate_enc_key",
            "callback": 7,
            "error": 8,
            "payload": {},
            "__TAURI_INVOKE_KEY__": INVOKE_KEY,
        })
        .to_string();
        let (tx, rx) = mpsc::channel();
        assert!(deliver_with(
            webview,
            limit,
            &url,
            &small,
            move |_, script| {
                let _ = tx.send(script);
            }
        ));
        let script = rx.recv_timeout(Duration::from_secs(2)).expect("rejection");
        assert!(
            script.starts_with("window.__TAURI_INTERNALS__.runCallback(8, ")
                && script.contains("not allowed"),
            "unexpected rejection script: {script}"
        );
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_utf8_limit_rejects_long_utf16_and_multibyte_utf8_strings() {
        use objc2_foundation::NSString;
        let ascii_ok = NSString::from_str(&"a".repeat(64));
        assert_eq!(macos::utf8_within_limit(&ascii_ok, 64).unwrap().len(), 64);
        assert!(macos::utf8_within_limit(&ascii_ok, 63).is_none());

        // 40 UTF-16 units ("é") encode to 80 UTF-8 bytes: fits UTF-16 check, caught by UTF-8 byte check.
        let multibyte = NSString::from_str(&"é".repeat(40));
        assert_eq!(multibyte.length(), 40);
        assert!(macos::utf8_within_limit(&multibyte, 64).is_none());
        assert_eq!(macos::utf8_within_limit(&multibyte, 80).unwrap().len(), 80);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_disconnect_all_removes_undetailed_and_detailed_signal_handlers() {
        use std::cell::Cell;
        use std::rc::Rc;
        use webkit2gtk::glib::prelude::ObjectExt;

        // `notify` is a detailed GObject signal (`G_SIGNAL_DETAILED`), matching `script-message-received` vs
        // `script-message-received::ipc` without needing `gtk::init` or an X11/Wayland display.
        let action = webkit2gtk::gio::SimpleAction::new("ipc", None);
        let hits = Rc::new(Cell::new(0usize));

        let h1 = hits.clone();
        action.connect_notify_local(None, move |_, _| h1.set(h1.get() + 1));
        let h2 = hits.clone();
        action.connect_notify_local(Some("enabled"), move |_, _| h2.set(h2.get() + 1));

        action.set_enabled(false);
        assert_eq!(hits.get(), 2);

        assert_eq!(linux::disconnect_all(&action, c"notify"), 2);
        assert_eq!(linux::disconnect_all(&action, c"notify"), 0);

        action.set_enabled(true);
        assert_eq!(hits.get(), 2);
    }
}
