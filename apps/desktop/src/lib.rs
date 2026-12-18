//! The Ghostly app: the same body for Desktop (`main.rs` calls [`run`]) and for mobile, where Tauri's
//! generated project loads this crate as a library and enters at [`run`].

// The Android host: the opener, clipboard, share sheet, notifications and save picker through Android (its Kotlin
// plugin), and what Android hands the app (deep links, shares, notification taps, network changes).
#[cfg(target_os = "android")]
mod android;
// Which of Android's reports have the app look at its network again (built for tests on every host).
#[cfg(any(target_os = "android", test))]
mod android_network;
// The share another app made on Android, until the page takes it (built for tests on every host).
#[cfg(any(target_os = "android", test))]
mod android_share;
#[cfg(desktop)]
mod app_sandbox;
#[cfg(desktop)]
mod app_window;
mod bitcoind_rpc;
#[cfg(any(target_os = "macos", test))]
mod bundle_folders;
mod clipboard;
mod commands;
// The e2e build pastes from a stand-in, never from the clipboard.
#[cfg(target_os = "linux")]
#[cfg_attr(feature = "e2e-driver", allow(dead_code))]
mod copied_files;
mod crypto;
mod device_state;
mod diagnostics;
mod downloads;
mod dropped_files;
// One Save or files.pick dialog at a time (Android has its own picker).
#[cfg(not(target_os = "android"))]
mod file_dialog;
// The macOS end-to-end tests' way into the page (debug builds with `--features e2e-driver` only).
#[cfg(any(test, feature = "e2e-driver"))]
#[cfg_attr(not(feature = "e2e-driver"), allow(dead_code))]
mod e2e_driver;
mod file_store;
mod file_stream;
#[cfg(desktop)]
mod forget_origins;
#[cfg(desktop)]
mod fullscreen;
mod hold_fetch;
#[cfg(desktop)]
mod hyperdht;
#[cfg(desktop)]
mod ipc_limit;
#[cfg(desktop)]
mod keep_awake;
mod link_preview;
mod linked_files;
mod lnd;
mod local_access;
mod local_fetch;
mod local_names;
mod message_store;
mod microphone;
// Android and iOS: the Desktop-only modules' commands, refusing (`commands!` is one list for every platform).
#[cfg(mobile)]
mod mobile;
mod native_call;
mod navigation;
mod notifications;
mod oidc;
mod paired_transport;
mod pkarr_client;
mod pkarr_network;
#[cfg(any(target_os = "linux", test))]
mod proxy_env;
mod pubky_session;
mod push_send;
mod records;
#[cfg(desktop)]
mod share;
#[cfg(target_os = "linux")]
mod single_instance;
#[cfg(test)]
mod test_support;
#[cfg(desktop)]
mod translate;
#[cfg(desktop)]
mod translate_models;
mod turn_network;
#[cfg(test)]
mod turn_record;
mod types;
mod unread_count;
#[cfg(desktop)]
mod viewer;
#[cfg(any(target_os = "macos", test))]
mod web_process;

use commands::AppState;
#[cfg(mobile)]
use mobile::{
    app_sandbox, forget_origins, hyperdht, keep_awake, share, translate, translate_models, viewer,
};
use pkarr_network::Pkarr;
use tauri::Manager;
#[cfg(desktop)]
use viewer::ViewerState;

/// Only the Ghostly window may call commands. The capabilities already say so;
/// this holds even if they are ever loosened, because the other windows run a
/// contact's code. One exception: `app_broker`, from an app window (`app-*`)
/// only, and from no other window, the Ghostly window included.
fn may_call(label: &str, command: &str) -> bool {
    if command == "app_broker" {
        app_sandbox::is_app_label(label)
    } else {
        label == "main"
    }
}

fn only_main<R: tauri::Runtime>(
    handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if !may_call(
            invoke.message.webview_ref().label(),
            invoke.message.command(),
        ) {
            invoke.resolver.reject("Not allowed from this window");
            return true;
        }
        handler(invoke)
    }
}

/// Every command the app registers: the same list for the app and for the
/// tests that check who may call them. `build.rs` declares the same names. Alphabetical, one per line
/// (a test checks), here, in `build.rs` and in `capabilities/default.json`.
macro_rules! commands {
    () => {
        tauri::generate_handler![
            app_sandbox::app_broker,
            app_sandbox::app_close,
            app_sandbox::app_focus,
            app_sandbox::app_focused,
            app_sandbox::app_open,
            app_sandbox::app_post,
            app_sandbox::app_post_bytes,
            app_sandbox::app_title,
            clipboard::copy_secret,
            clipboard::incoming_share_done,
            clipboard::incoming_share_take,
            clipboard::read_clipboard_files,
            clipboard::read_clipboard_text,
            clipboard::read_pasted_bytes,
            commands::bitcoind_rpc,
            commands::call_service,
            commands::close_service_windows,
            commands::connection_service,
            commands::create_keypair,
            commands::decrypt_text,
            commands::diagnostic_log,
            commands::encrypt_text,
            commands::generate_enc_key,
            commands::get_profile,
            commands::get_public_key,
            commands::group_call_fetch,
            commands::hide_from_switcher,
            commands::hold_fetch,
            commands::link_preview_fetch,
            commands::lnd_request,
            commands::local_fetch,
            commands::local_service_allow,
            commands::local_service_forget,
            commands::open_app_settings,
            commands::open_payment_link,
            commands::open_project_link,
            commands::open_pubky_passport,
            commands::open_service_window,
            commands::open_web_link,
            commands::pkarr_network_changed,
            commands::pkarr_status,
            commands::pubky_session_close,
            commands::pubky_session_fetch,
            commands::publish_messages,
            commands::publish_records,
            commands::publish_signed_packet,
            commands::push_send,
            commands::resolve_messages,
            commands::resolve_records,
            commands::service_respond,
            commands::set_menu_titles,
            commands::set_pkarr_relays,
            commands::system_bars,
            commands::test_network,
            commands::turn_put,
            commands::turn_read,
            commands::turn_warm,
            commands::under_test,
            commands::updater_can_install,
            commands::webkit_version,
            device_state::device_state_read,
            device_state::device_state_write,
            dropped_files::choose_dropped_files,
            dropped_files::read_dropped_files,
            file_store::file_bytes_append,
            file_store::file_bytes_close,
            file_store::file_bytes_digest,
            file_store::file_bytes_flush,
            file_store::file_bytes_link,
            file_store::file_bytes_read,
            file_store::file_bytes_remove,
            file_store::file_bytes_remove_where,
            file_store::file_bytes_room,
            file_store::file_bytes_save,
            file_store::file_bytes_size,
            file_store::file_bytes_truncate,
            file_store::file_bytes_usage,
            file_stream::file_bytes_stream_close,
            file_stream::file_bytes_stream_open,
            forget_origins::forget_service_origins,
            hyperdht::paired_hyperdht_address,
            hyperdht::paired_hyperdht_close,
            hyperdht::paired_hyperdht_connect,
            hyperdht::paired_hyperdht_parting,
            hyperdht::paired_hyperdht_send,
            hyperdht::paired_hyperdht_start,
            hyperdht::paired_hyperdht_stop,
            hyperdht::paired_hyperdht_took,
            keep_awake::keep_awake,
            linked_files::linked_files_entry,
            linked_files::linked_files_forget,
            linked_files::linked_files_list,
            linked_files::linked_files_pick,
            linked_files::linked_files_pick_cancel,
            linked_files::linked_files_read,
            message_store::message_store_close,
            message_store::message_store_delete,
            message_store::message_store_drop,
            message_store::message_store_open,
            message_store::message_store_query,
            message_store::message_store_write,
            native_call::native_call_accept,
            native_call::native_call_answer,
            native_call::native_call_camera,
            native_call::native_call_close,
            native_call::native_call_devices,
            native_call::native_call_devices_watch,
            native_call::native_call_levels,
            native_call::native_call_microphone,
            native_call::native_call_mute,
            native_call::native_call_offer,
            native_call::native_call_open,
            native_call::native_call_speaker,
            native_call::native_call_stats,
            native_call::native_call_support,
            native_call::native_camera_close,
            native_call::native_camera_open,
            native_call::native_microphone_meter,
            native_call::native_microphone_meter_close,
            native_call::native_pictures_shown,
            native_call::native_speaker_test,
            notifications::native_clear_notification,
            notifications::native_clear_notifications,
            notifications::native_notification_permission,
            notifications::native_notification_tap,
            notifications::native_private_notification,
            notifications::open_notification_settings,
            oidc::oidc_interrupted,
            oidc::oidc_loopback_cancel,
            oidc::oidc_loopback_start,
            oidc::oidc_loopback_wait,
            paired_transport::paired_iroh_address,
            paired_transport::paired_iroh_connect,
            paired_transport::paired_iroh_start,
            paired_transport::paired_iroh_stop,
            paired_transport::paired_native_close,
            paired_transport::paired_native_parting,
            paired_transport::paired_native_send,
            paired_transport::paired_native_took,
            share::share_text,
            translate::translate_texts,
            translate_models::translation_download,
            translate_models::translation_remove,
            translate_models::translation_status,
            unread_count::native_unread_count,
        ]
    };
}

/// The system clipboard; an empty one in a build for the end-to-end tests, which never read the clipboard
/// of the machine they run on.
fn clipboard_source() -> clipboard::ClipboardSource {
    #[cfg(feature = "e2e-driver")]
    return clipboard::ClipboardSource::fixed(|| Ok(String::new()));
    #[cfg(not(feature = "e2e-driver"))]
    clipboard::ClipboardSource::system()
}

/// Files and pictures on the system clipboard, for a paste; none in a build for the end-to-end tests.
fn paste_source() -> clipboard::PasteSource {
    #[cfg(feature = "e2e-driver")]
    return clipboard::PasteSource::fixed(|| Ok(clipboard::Pasted::Nothing));
    #[cfg(not(feature = "e2e-driver"))]
    clipboard::PasteSource::system()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the WebView and any other thread: a proxy in the environment is never handed this machine's own
    // requests (the stored files the page plays from 127.0.0.1).
    #[cfg(target_os = "linux")]
    proxy_env::exempt_loopback();
    // First of all, before anything here can make an HTTPS request (logcat shows it: RustStdoutStderr).
    #[cfg(target_os = "android")]
    if let Err(error) = android_tls() {
        eprintln!("tls: Android's certificate verifier is not ready: {error}");
    }
    #[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
    let mut context = tauri::generate_context!();
    // A Mac bundle renamed after it was built keeps its own data, cache and log folders (`bundle_folders`).
    #[cfg(target_os = "macos")]
    bundle_folders::apply(&mut context);
    // Launched again on the same profile, it brings the running window forward and leaves here, before Tauri and
    // its threads start (an exit under tao's X11 thread could crash).
    #[cfg(target_os = "linux")]
    if single_instance::hand_over(&context.config().identifier) {
        return;
    }
    let builder = tauri::Builder::default();
    // Every window other than `main` replaces Tauri's unbounded post-message handler as soon as its webview is
    // created (`ipc_limit::guard`), before an untrusted page can stall the shared UI thread on JSON parsing.
    #[cfg(desktop)]
    let builder = builder.plugin(ipc_limit::guard());
    #[cfg(target_os = "linux")]
    let builder = single_instance::register(builder, &context.config().identifier);

    // On a Mac, the app menu with New Chat (Cmd+N) and Settings… (Cmd+,); Linux and Windows keep no menu bar.
    #[cfg(target_os = "macos")]
    let builder = builder.menu(app_window::menu);
    // The Ghostly window's page whose process WebKit ended: loaded again a few times, waiting longer each time, then the
    // person is asked instead of a window that reloads forever (`web_process`).
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(web_process::ended);

    let pkarr = Pkarr::desktop().expect("Failed to create pkarr client");

    // Updating is always the user's doing: the plugin only looks and downloads
    // when the UI asks, and the release it takes has to carry our signature. Desktop only: an APK updates otherwise.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    // A contact's app (`viewer`) and an installed app (`app_sandbox`) open in windows of their own: Desktop only.
    #[cfg(desktop)]
    let builder = builder
        .manage(ViewerState::default())
        .manage(app_sandbox::AppSandboxState::default())
        .manage(hyperdht::HyperState::default())
        // Translation on this computer, by the runtime downloaded with the first language model (none: not installed).
        .manage(translate::TranslateState::default())
        // Its models and the runtime, downloaded only when the person says yes, each file checked against its pin.
        .manage(translate_models::ModelsState::default())
        .register_asynchronous_uri_scheme_protocol(viewer::SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_string();
            tauri::async_runtime::spawn(async move {
                responder.respond(viewer::handle(app, label, request).await);
            });
        })
        // An installed app's window (WISP 12xx): the runner, under its own policy.
        .register_uri_scheme_protocol(app_sandbox::SCHEME, |ctx, request| {
            app_sandbox::handle(ctx.app_handle(), ctx.webview_label(), &request)
        })
        .on_window_event(|window, event| match event {
            tauri::WindowEvent::Destroyed => {
                viewer::forget_window(window.app_handle(), window.label());
                app_sandbox::forget_window(window.app_handle(), window.label());
            }
            // Closing the Ghostly window on a Mac hides it: the app runs on until Cmd+Q. Elsewhere it ends the app,
            // once the page has said goodbye.
            tauri::WindowEvent::CloseRequested { api, .. } => on_close_requested(window, api),
            _ => {}
        })
        .on_menu_event(|app, event| {
            app_window::on_menu_event(app, event.id().as_ref());
        })
        .on_page_load(on_page_load);
    // What a contact's app kept, cleared in a hidden window of its origin when the page forgets it.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let builder = builder.manage(forget_origins::ForgetState::default());

    // Android's own host, before the app's setup: what started the app (a share, a sign-in's link) comes with it.
    #[cfg(target_os = "android")]
    let builder = builder
        .plugin(android::init())
        .manage(android::Incoming::default())
        .manage(android::NotificationTap::default());

    let app = builder
        // The Ghostly window stays on the app's own pages, whatever is dropped on it.
        .plugin(navigation::guard())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState { pkarr })
        .manage(paired_transport::TransportState::default())
        .manage(oidc::OidcState::default())
        .manage(clipboard_source())
        .manage(paste_source())
        .manage(clipboard::SecretSink::system())
        .manage(clipboard::PasteShelf::default())
        .manage(dropped_files::DroppedFiles::default())
        .setup(|app| {
            // The app's log, where the peer and the Pkarr client say how a link is doing.
            if let Ok(dir) = app.path().app_log_dir() {
                diagnostics::init(&dir);
            }
            // The DHT node, unless the last run kept to the relays (Hide my IP from contacts).
            app.state::<AppState>()
                .pkarr
                .start(app.path().app_data_dir().ok());
            notifications::install(app.handle());
            #[cfg(target_os = "linux")]
            {
                let app = app.handle().clone();
                exit_on_signals(move || app.exit(0));
            }
            // Files sent and received in chats, one folder per profile.
            // The local apps each profile shares, allowed by the person in a native dialog: all `local_fetch` may reach.
            app.manage(local_access::LocalAccess::load(
                app.path().app_data_dir()?.join("local-services.json"),
            ));
            // Files and folders the person picked for an app: links (paths), never copies, one folder per profile.
            app.manage(linked_files::LinkedFiles::new(
                app.path().app_data_dir()?.join("linked"),
            ));
            let files = file_store::FileStore::new(app.path().app_data_dir()?.join("files"));
            files.keep_private();
            files.remove_staged_saves();
            files.remove_unfinished_saves();
            app.manage(files);
            let messages = message_store::MessageStoreManager::new(
                app.path().app_data_dir()?.join("messages"),
            );
            messages.keep_private();
            app.manage(messages);
            // A video's Full screen button works in the Ghostly window (WKWebView has it off, WebView2 fills only
            // the webview).
            if let Some(main) = app.get_webview_window("main") {
                #[cfg(desktop)]
                fullscreen::install(&main);
                // A voice message's microphone: WebKitGTK denies it unless the app answers.
                microphone::install(&main);
                // A file is saved through the app's own Save only, never by the WebView's own menu.
                downloads::install(&main);
                // A file dragged in from a file manager reaches the chat (WebKitGTK hands the page its address only).
                dropped_files::install(&main);
            }
            #[cfg(feature = "e2e-driver")]
            {
                // The apps under test stay out of the Dock and never take the focus from whoever is at the Mac.
                #[cfg(target_os = "macos")]
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
                e2e_driver::start(app.handle());
            }
            Ok(())
        })
        // Stored files played in place (a video over the size a page can hold), by a token the page got.
        .manage(file_stream::StreamGrants::default())
        .register_asynchronous_uri_scheme_protocol(
            file_stream::SCHEME,
            |ctx, request, responder| {
                let app = ctx.app_handle().clone();
                let label = ctx.webview_label().to_string();
                tauri::async_runtime::spawn_blocking(move || {
                    let response = match (
                        app.try_state::<file_store::FileStore>(),
                        app.try_state::<file_stream::StreamGrants>(),
                    ) {
                        (Some(store), Some(grants)) => {
                            file_stream::respond(&store, &grants, &label, &request)
                        }
                        _ => tauri::http::Response::builder()
                            .status(tauri::http::StatusCode::NOT_FOUND)
                            .body(Vec::new())
                            .unwrap(),
                    };
                    file_stream::trace(&request, &response);
                    responder.respond(response);
                });
            },
        )
        .invoke_handler(only_main(commands!()))
        .build(context)
        .expect("error while running tauri application");
    // Before any window (they are made when the app runs): the folder WebKit keeps the Ghostly window's storage in.
    #[cfg(target_os = "linux")]
    if let Ok(dir) = app.path().app_data_dir() {
        keep_data_private(&dir);
    }
    // Before any window (they are made when the app runs): the files a contact's app forgotten last time left behind,
    // which WebKit no longer holds open now.
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    forget_origins::clean_at_launch(app.handle());
    app.run(on_run_event);
}

/// Android: rustls-platform-verifier checks every HTTPS certificate with Android's own verifier, through the JVM, and
/// panics on a request made before it knows the JVM and the app's context. Tao sets both in the activity's `onCreate`
/// before it calls `run`.
#[cfg(target_os = "android")]
fn android_tls() -> Result<(), String> {
    let android = ndk_context::android_context();
    // SAFETY: the pointers are the process's JavaVM and the application context, which tao keeps as a global
    // reference for the life of the process.
    let vm = unsafe { jni::JavaVM::from_raw(android.vm().cast()) };
    // For the scope: a thread this attaches is detached again, and one the JVM attached (Android's main thread) is
    // left as it was.
    vm.attach_current_thread_for_scope(|env| {
        let context = unsafe { jni::objects::JObject::from_raw(env, android.context().cast()) };
        rustls_platform_verifier::android::init_with_env(env, context)
    })
    .map_err(|e: jni::errors::Error| e.to_string())
}

/// A document takes the Ghostly window's place (`Started`: it is committed, and no script of it has run): the app
/// opening, the page loaded again, the WebView back after its process died. A route change inside the page is no
/// load. What the page before it held in Rust by ids only it knew goes with it. Desktop only: when Android's WebView
/// says a page started was not tried.
#[cfg(desktop)]
fn on_page_load<R: tauri::Runtime>(
    webview: &tauri::Webview<R>,
    payload: &tauri::webview::PageLoadPayload<'_>,
) {
    if webview.label() == "main"
        && matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
    {
        page_started(webview.app_handle());
    }
}

/// The native listeners of the page before this one: stopped, their eight places free (`TransportState::page_started`);
/// its apps' file dialogs: let go. The app windows it opened close (`app_sandbox::page_started`), and so do the
/// windows of its contacts' apps (`viewer::close_all`): the page there now would answer them for another profile.
/// The tokens it got to play stored files stop serving them (`StreamGrants::close_all`).
#[cfg(desktop)]
fn page_started<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    app_sandbox::page_started(app);
    viewer::close_all(app);
    if let Some(grants) = app.try_state::<file_stream::StreamGrants>() {
        grants.close_all();
    }
    if let Some(transports) = app.try_state::<paired_transport::TransportState>() {
        transports.page_started();
    }
    if let Some(hyperdht) = app.try_state::<hyperdht::HyperState>() {
        hyperdht.page_started();
    }
    // Its apps' file dialogs, still on screen: they keep nothing (`LinkedFiles::page_started`).
    if let Some(links) = app.try_state::<linked_files::LinkedFiles>() {
        links.page_started();
    }
    // Any SQLite message store opened by the previous page is locked and checkpointed before the new page runs.
    if let Some(messages) = app.try_state::<message_store::MessageStoreManager>() {
        messages.close_all();
    }
    // The cookie jars of its Pubky approvals, which it can no longer close (`pubky_session::page_started`).
    pubky_session::page_started();
    // Its cameras, microphone meters and calls (Linux): stopped, and its device watch no longer told.
    native_call::page_started();
}

/// How long the page gets to say goodbye to its contacts before an exit it can be told about goes on.
const DEPART_MS: u64 = 400;
/// How long exiting waits, at most, for the native connections to close.
const CLOSE_MS: u64 = 500;

/// Set once the page has been told to say goodbye: the close or exit held for it goes on the next time it is asked.
static DEPARTING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Tells the Ghostly page to say goodbye on every live session (`ghostly-departing`, then `paired-bye`), once. False
/// when it was told already, or there is no page left to tell: what asked goes on at once.
fn depart<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    let Some(page) = app.get_webview_window("main") else {
        return false;
    };
    if DEPARTING.swap(true, std::sync::atomic::Ordering::SeqCst) {
        return false;
    }
    let _ = page.eval("window.dispatchEvent(new Event('ghostly-departing'))");
    tauri::async_runtime::spawn(part(app));
    true
}

/// What the page left to be said for it on its sessions as the app goes (a call's hang-up), said now by the
/// transports themselves: a logout or a shutdown signals WebKit's processes with the app, and the page's own goodbye
/// then never runs. Said again by the page, it is one the contact already heard (`PairedCalls.parting`, in core).
fn part<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> impl std::future::Future<Output = ()> + Send + 'static {
    let transports = app
        .try_state::<paired_transport::TransportState>()
        .map(|state| state.inner().clone());
    #[cfg(desktop)]
    let hyperdht = app
        .try_state::<hyperdht::HyperState>()
        .map(|state| state.inner().clone());
    async move {
        let Some(transports) = transports else {
            return;
        };
        #[cfg(desktop)]
        if let Some(hyperdht) = hyperdht {
            hyperdht.part().await;
        }
        transports.part().await;
    }
}

/// The app exits, whatever ended it: what the page left to be said goes first (`part`, within `DEPART_MS`), then the
/// native connections close (within `CLOSE_MS`). Cmd+Q and `quit` on macOS end the app from
/// `applicationWillTerminate`, with no `ExitRequested` and so no `depart`: a call's hang-up said only by `depart`
/// was lost there, and the contact's call stayed up until its media gave up. After `depart` there is nothing left.
async fn leave<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let parting = part(app);
    let transports = app
        .state::<paired_transport::TransportState>()
        .inner()
        .clone();
    let _ = tokio::time::timeout(std::time::Duration::from_millis(DEPART_MS), parting).await;
    transports
        .shutdown(std::time::Duration::from_millis(CLOSE_MS))
        .await;
}

/// A window asked to close. The Ghostly window on a Mac hides (`app_window`). On Linux and Windows its close ends the
/// app, and the exit that follows comes after Tauri has dropped the window and its page: the close itself is held for
/// `DEPART_MS` while the page says goodbye, then made again, and the app exits with it. Tauri ends the app only after
/// its last window, and an installed app's window or a viewer (`app-*`, `svc-*`) whose broker was the Ghostly page
/// kept it running with no Ghostly window: their calls got no answer, and a new launch was held until they closed
/// (agents#1069).
#[cfg(desktop)]
fn on_close_requested<R: tauri::Runtime>(window: &tauri::Window<R>, api: &tauri::CloseRequestApi) {
    if app_window::hides_on_close(window.label()) {
        app_window::on_close_requested(window, api);
        return;
    }
    if window.label() != "main" || !depart(window.app_handle()) {
        return;
    }
    api.prevent_close();
    hold_close(window.clone());
}

#[cfg(desktop)]
/// The window a held close acts on: `tauri::Window`, and a recording one in the tests.
trait Closing: Send + 'static {
    fn hide(&self);
    fn close(&self);
    /// The app goes with the Ghostly window: every other window too (`app.exit`, its goodbye said already).
    fn exit(&self);
}

#[cfg(desktop)]
impl<R: tauri::Runtime> Closing for tauri::Window<R> {
    fn hide(&self) {
        let _ = tauri::Window::hide(self);
    }
    fn close(&self) {
        let _ = tauri::Window::close(self);
    }
    fn exit(&self) {
        self.app_handle().exit(0);
    }
}

#[cfg(desktop)]
/// The held close: the window leaves the screen at once, as a close does (its page, hidden, still says goodbye),
/// and closes for good `DEPART_MS` later, the app with it, whatever other windows are open.
fn hold_close(window: impl Closing) {
    window.hide();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(DEPART_MS)).await;
        window.close();
        window.exit();
    });
}

/// Linux: the app's data folder is the user's alone from the first launch. WebKitGTK keeps the Ghostly window's
/// storage (IndexedDB, localStorage) in it with the umask's modes, open to every account on a machine whose home
/// folders others may enter; one folder at 0700 closes everything under it, whatever mode WebKit gives its files.
/// Best effort.
#[cfg(target_os = "linux")]
fn keep_data_private(dir: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::create_dir_all(dir);
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
}

/// A request to quit from outside the app (a logout or a shutdown sends SIGTERM, a terminal Ctrl+C SIGINT, a closed
/// terminal SIGHUP): the first one runs `quit`, the app's `app.exit`, so it leaves as its window's close makes it
/// leave: the page says goodbye (`on_run_event`), the native connections close and the app's notifications leave the
/// desktop's list. A second SIGTERM or SIGINT ends the process at once; a SIGHUP after the first does not: a logout
/// sends one right behind its SIGTERM (logind's SendSIGHUP), and it ended the exit just begun with the call it was
/// hanging up. The handlers are in place when this returns.
#[cfg(target_os = "linux")]
fn exit_on_signals(quit: impl FnOnce() + Send + 'static) {
    use tokio::signal::unix::{signal, SignalKind};
    let signals = tauri::async_runtime::block_on(async {
        Ok::<_, std::io::Error>((
            signal(SignalKind::terminate())?,
            signal(SignalKind::interrupt())?,
            signal(SignalKind::hangup())?,
        ))
    });
    let (mut term, mut int, mut hup) = match signals {
        Ok(signals) => signals,
        Err(error) => {
            eprintln!("signals: a SIGTERM will end the app without its goodbye: {error}");
            return;
        }
    };
    tauri::async_runtime::spawn(async move {
        let mut quit = Some(quit);
        loop {
            let kind = tokio::select! {
                _ = term.recv() => SignalKind::terminate(),
                _ = int.recv() => SignalKind::interrupt(),
                _ = hup.recv() => SignalKind::hangup(),
            };
            match quit.take() {
                Some(quit) => quit(),
                None if kind == SignalKind::hangup() => {}
                None => std::process::exit(128 + kind.as_raw_value()),
            }
        }
    });
}

/// Leaving well: contacts hear this app go at once, and watch for it to come back (a restart is back
/// in seconds), rather than noticing when their liveness gives up a minute later.
/// - The Ghostly window closed on Linux or Windows: see `on_close_requested`.
/// - Any other exit the loop is asked for (`app.exit`): held for `DEPART_MS` while the page says goodbye, then let
///   through.
/// - Every exit, those or a quit that nothing can hold (Cmd+Q and `quit` on macOS end the process
///   from `applicationWillTerminate`): a call's hang-up the page left is said, the native connections close, so each
///   contact sees its close (`leave`), on Linux the app's notifications go from the desktop's list
///   (`notifications::exit`), and a save cut short leaves no partial copy (`FileStore::remove_unfinished_saves`).
fn on_run_event(app: &tauri::AppHandle, event: tauri::RunEvent) {
    match event {
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            if !depart(app) {
                return;
            }
            api.prevent_exit();
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(DEPART_MS)).await;
                app.exit(code.unwrap_or(0));
            });
        }
        // The Dock icon clicked: the Ghostly window back, hidden by a close.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen { .. } => app_window::show_main(app),
        tauri::RunEvent::Exit => {
            // A Save a copy still running ends with the app (its copy runs on a thread exit does not wait for): its
            // hidden partial copy goes from the folder the person chose.
            if let Some(files) = app.try_state::<file_store::FileStore>() {
                files.remove_unfinished_saves();
            }
            tauri::async_runtime::block_on(leave(app));
            notifications::exit();
            // Ghostly launched again while this app was leaving: that launch starts now, a window of its own.
            #[cfg(target_os = "linux")]
            single_instance::relaunch(app);
        }
        _ => {}
    }
}

/// The IPC path a page takes, run against the real capabilities: a window
/// showing a contact's app must not reach a single command.
#[cfg(test)]
mod tests {
    // covers: services.desktop-viewer
    use super::*;
    use std::collections::BTreeSet;
    use tauri::ipc::{CallbackFn, InvokeBody};
    use tauri::test::{get_ipc_response, mock_builder, MockRuntime, INVOKE_KEY};
    use tauri::webview::InvokeRequest;
    use tauri::{WebviewUrl, WebviewWindow, WebviewWindowBuilder};

    /// The names `build.rs` declares, read from its source.
    fn declared() -> Vec<String> {
        let source = include_str!("../build.rs");
        let list = &source[source.find("const COMMANDS").unwrap()..];
        let list = &list[list.find("= &[").unwrap() + 4..list.find("];").unwrap()];
        list.split(',')
            .map(|name| name.trim().trim_matches('"').to_string())
            .filter(|name| !name.is_empty())
            .collect()
    }

    /// The names `commands!` registers (what `invoke_handler` takes), read from this file's source.
    fn registered() -> Vec<String> {
        let source = include_str!("lib.rs");
        let list = &source[source.find("tauri::generate_handler![").unwrap()..];
        let list = &list[list.find('[').unwrap() + 1..list.find(']').unwrap()];
        list.split(',')
            .map(|path| path.trim().rsplit("::").next().unwrap().to_string())
            .filter(|name| !name.is_empty())
            .collect()
    }

    fn capability() -> serde_json::Value {
        serde_json::from_str(include_str!("../capabilities/default.json")).unwrap()
    }

    /// The app windows' capability (WISP 12xx).
    fn app_capability() -> serde_json::Value {
        serde_json::from_str(include_str!("../capabilities/app.json")).unwrap()
    }

    /// The commands a capability grants (`allow-<name>`), as command names.
    fn granted_by(capability: &serde_json::Value) -> BTreeSet<String> {
        capability["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.as_str()?.strip_prefix("allow-"))
            .map(|p| p.replace('-', "_"))
            .collect()
    }

    /// The app as `run()` builds it, every command and state included, on the mock runtime.
    fn app() -> tauri::App<MockRuntime> {
        let relay = format!("http://127.0.0.1:{}", test_support::closed_port());
        mock_builder()
            .plugin(ipc_limit::guard())
            // Registered like the real one: Tauri treats app schemes as local pages.
            .register_uri_scheme_protocol(viewer::SCHEME, |_, _| {
                tauri::http::Response::new(Vec::new())
            })
            .register_uri_scheme_protocol(app_sandbox::SCHEME, |_, _| {
                tauri::http::Response::new(Vec::new())
            })
            .manage(AppState {
                pkarr: Pkarr::new(None, &[relay.parse().unwrap()]).unwrap(),
            })
            .manage(ViewerState::default())
            .manage(app_sandbox::AppSandboxState::default())
            .manage(paired_transport::TransportState::default())
            .manage(hyperdht::HyperState::default())
            .manage(translate::TranslateState::default())
            .manage(translate_models::ModelsState::default())
            .manage(oidc::OidcState::default())
            .manage(local_access::LocalAccess::default())
            .manage(message_store::MessageStoreManager::default())
            .invoke_handler(only_main(commands!()))
            .build(tauri::generate_context!(test = true))
            .expect("app")
    }

    fn invoke(
        window: &WebviewWindow<MockRuntime>,
        url: &str,
        cmd: &str,
        body: serde_json::Value,
    ) -> Result<serde_json::Value, serde_json::Value> {
        get_ipc_response(
            window,
            InvokeRequest {
                cmd: cmd.into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: url.parse().unwrap(),
                body: InvokeBody::Json(body),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.to_string(),
            },
        )
        .map(|body| body.deserialize().unwrap())
    }

    fn viewer(app: &tauri::App<MockRuntime>, label: &str) -> (WebviewWindow<MockRuntime>, String) {
        let url = format!("{}://atlas.peer/", viewer::SCHEME);
        let window =
            WebviewWindowBuilder::new(app, label, WebviewUrl::CustomProtocol(url.parse().unwrap()))
                .build()
                .unwrap();
        (window, url)
    }

    /// Arguments every command accepts, so a refusal is the window's and not the payload's.
    fn arguments() -> serde_json::Value {
        let mut arguments = serde_json::json!({
            "request": false, "id": "1", "body": "x", "seedB64": "x", "events": "__CHANNEL__:1",
            "endpointId": 0, "connectionId": 0, "descriptor": {}, "text": "x",
            "encKeyB64": "x", "keyB64": "x", "plaintext": "x", "encoded": "x",
            "messages": [], "ackTimestamp": 0, "records": [], "publicKeyZ32": "x",
            "url": "http://127.0.0.1:9/", "method": "GET", "headers": [], "wallet": "",
            "user": "", "password": "", "params": [], "macaroon": "00", "path": "/v1/x",
            "timeoutMs": 1, "peer": "p", "service": "s", "title": "t",
            "response": {"status": 200, "headers": [], "bodyB64": ""},
            "port": 0, "expectedState": "x", "space": "x", "prefix": "", "size": 0,
            "offset": 0, "length": 0, "name": "x", "session": "x", "payloadB64": "x",
        });
        // Past what one `json!` expands.
        arguments["relays"] = serde_json::json!([]);
        arguments["readRelays"] = serde_json::json!(false);
        arguments["frames"] = serde_json::json!("__CHANNEL__:1");
        arguments["offer"] = serde_json::json!("x");
        arguments["answer"] = serde_json::json!("x");
        arguments["muted"] = serde_json::json!(false);
        arguments["camera"] = serde_json::json!(null);
        arguments["mime"] = serde_json::json!("video/mp4");
        arguments["token"] = serde_json::json!("x");
        arguments["origin"] = serde_json::json!("http://127.0.0.1:9");
        arguments["profile"] = serde_json::json!("x");
        arguments["record"] = serde_json::json!(null);
        arguments["count"] = serde_json::json!(0);
        arguments["tag"] = serde_json::json!("x");
        arguments["pair"] = serde_json::json!("pt-en");
        arguments["texts"] = serde_json::json!([]);
        arguments["linkId"] = serde_json::json!("c");
        arguments["query"] = serde_json::json!({"op": "getAllChatSummaries"});
        arguments
    }

    #[test]
    fn build_rs_capabilities_and_permission_files_name_the_same_commands() {
        let declared: BTreeSet<String> = declared().into_iter().collect();
        let main = granted_by(&capability());
        let app = granted_by(&app_capability());
        let granted: BTreeSet<String> = main.union(&app).cloned().collect();
        assert_eq!(granted, declared, "every command granted, nothing else");
        assert!(
            !main.contains("app_broker"),
            "the Ghostly window has no broker"
        );
        for command in &declared {
            let file = format!(
                "{}/permissions/autogenerated/{command}.toml",
                env!("CARGO_MANIFEST_DIR")
            );
            assert!(std::path::Path::new(&file).exists(), "{file}");
        }
    }

    /// Each list is in alphabetical order, one entry per line, so two pull requests that add commands add
    /// lines in different places and do not conflict.
    #[test]
    fn the_command_lists_are_in_alphabetical_order() {
        let source = include_str!("lib.rs");
        let list = &source[source.find("tauri::generate_handler![").unwrap()..];
        let list = &list[list.find('[').unwrap() + 1..list.find(']').unwrap()];
        let paths: Vec<String> = list
            .split(',')
            .map(|path| path.trim().to_string())
            .filter(|path| !path.is_empty())
            .collect();
        let granted: Vec<String> = capability()["permissions"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|p| p.as_str())
            .filter(|p| p.starts_with("allow-"))
            .map(str::to_string)
            .collect();
        let lists: [(&str, Vec<String>); 3] = [
            ("lib.rs commands!", paths),
            ("build.rs COMMANDS", declared()),
            ("capabilities/default.json allow-*", granted),
        ];
        for (name, list) in lists {
            let mut sorted = list.clone();
            sorted.sort();
            assert_eq!(list, sorted, "{name} is not in alphabetical order");
        }
    }

    #[test]
    fn the_capability_is_for_the_ghostly_window_and_its_local_pages_only() {
        let capability = capability();
        assert_eq!(capability["windows"], serde_json::json!(["main"]));
        assert!(capability.get("webviews").is_none());
        assert!(capability.get("remote").is_none(), "no remote URL may call");
        assert!(capability.get("platforms").is_none());
    }

    /// An installed app's window gets its broker and nothing else: no `core:default`, no plugin, no event.
    #[test]
    fn the_app_capability_is_the_broker_alone_for_app_windows() {
        // covers: apps.desktop-sandbox
        let capability = app_capability();
        assert_eq!(capability["windows"], serde_json::json!(["app-*"]));
        assert_eq!(
            capability["permissions"],
            serde_json::json!(["allow-app-broker"])
        );
        assert!(capability.get("webviews").is_none());
        assert!(capability.get("remote").is_none(), "no remote URL may call");
    }

    #[test]
    fn only_app_windows_may_call_the_broker_and_they_may_call_nothing_else() {
        // covers: apps.desktop-sandbox
        assert!(may_call("app-0123456789abcdef", "app_broker"));
        for label in ["main", "svc-1", "app-", "app", "apps-1", "xapp-1", "App-1"] {
            assert!(!may_call(label, "app_broker"), "{label}");
        }
        for command in registered().iter().filter(|c| *c != "app_broker") {
            assert!(!may_call("app-1", command), "{command}");
            assert!(may_call("main", command), "{command}");
        }
        // The Ghostly window's side of the broker: it opens app windows, answers them, brings them to the front, names
        // them and closes them; an app window does none of that.
        for command in [
            "app_open",
            "app_post",
            "app_post_bytes",
            "app_focus",
            "app_focused",
            "app_title",
            "app_close",
        ] {
            assert!(registered().iter().any(|c| c == command), "{command}");
            assert!(may_call("main", command), "{command}");
            for label in ["app-1", "app-0123456789abcdef", "svc-1"] {
                assert!(!may_call(label, command), "{label} {command}");
            }
        }
    }

    /// Through the real IPC path: the broker answers an app window, which every other command refuses.
    #[test]
    fn an_app_window_reaches_the_broker_and_no_other_command() {
        // covers: apps.desktop-sandbox
        let app = app();
        let request = serde_json::from_value(serde_json::json!({
            "app": "ana/chess", "title": "Chess", "entry": "<p>chess</p>",
        }))
        .unwrap();
        let label = app_sandbox::open(app.handle(), request).unwrap();
        let window = app.get_webview_window(&label).unwrap();
        let runner = format!("{}://localhost/", app_sandbox::SCHEME);
        let entry = invoke(
            &window,
            &runner,
            "app_broker",
            serde_json::json!({"request": {"type": "start"}}),
        )
        .unwrap();
        // As its JSON text, which the runner parses (`app_sandbox::json_response`).
        assert_eq!(entry, "\"<p>chess</p>\"");
        // Any other request goes to the Ghostly window's broker, under this window's label: here nobody
        // answers it.
        let error = invoke(
            &window,
            &runner,
            "app_broker",
            serde_json::json!({"request": {"id": 1, "type": "context", "args": [], "app": "bob/snake"}}),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("No answer"), "{error}");
        for command in registered().iter().filter(|c| *c != "app_broker") {
            let error = invoke(&window, &runner, command, arguments())
                .expect_err(command)
                .to_string();
            assert!(error.contains("not allowed"), "{command}: {error}");
        }
        // Plugins answer their own capabilities, which an app window has none of.
        for command in [
            "plugin:event|listen",
            "plugin:event|emit",
            "plugin:window|close",
            "plugin:webview|create_webview_window",
            "plugin:app|version",
        ] {
            let error = invoke(&window, &runner, command, serde_json::json!({}))
                .expect_err(command)
                .to_string();
            assert!(
                error.contains("not allowed") || error.contains("not found"),
                "{command}: {error}"
            );
        }
        // The same page outside its window: a remote page, or one in a window that is not an app's.
        let error = invoke(
            &window,
            "https://evil.example/",
            "app_broker",
            serde_json::json!({"request": {"type": "context"}}),
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("not allowed"), "{error}");
    }

    /// The Ghostly window's broker answers an app's read with the bytes as the request's raw body, the window and the
    /// request it answers in its headers (`app_post_bytes`): through the real IPC path, as `apps/ui` desktopOpener sends it.
    #[test]
    fn the_ghostly_window_answers_an_app_with_raw_bytes() {
        // covers: apps.desktop-sandbox
        let app = app();
        let request = serde_json::from_value(serde_json::json!({
            "app": "ana/cinema", "title": "Cinema", "entry": "<p>cinema</p>",
        }))
        .unwrap();
        let label = app_sandbox::open(app.handle(), request).unwrap();
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let post = |body: InvokeBody, headers: &[(&'static str, &str)]| {
            let mut map = tauri::http::HeaderMap::new();
            for (name, value) in headers {
                map.insert(*name, value.parse().unwrap());
            }
            get_ipc_response(
                &main,
                InvokeRequest {
                    cmd: "app_post_bytes".into(),
                    callback: CallbackFn(0),
                    error: CallbackFn(1),
                    url: "tauri://localhost".parse().unwrap(),
                    body,
                    headers: map,
                    invoke_key: INVOKE_KEY.to_string(),
                },
            )
            .map(|_| ())
            .map_err(|e| e.to_string())
        };
        // No request of that window waits for id 3: nobody to tell, as for `app_post`.
        post(
            InvokeBody::Raw(vec![0, 1, 2]),
            &[("x-label", &label), ("x-id", "3")],
        )
        .unwrap();
        let error = post(InvokeBody::Raw(vec![0]), &[("x-id", "3")]).unwrap_err();
        assert!(error.contains("Missing x-label"), "{error}");
        let error = post(
            InvokeBody::Json(serde_json::json!({"label": label, "id": 3})),
            &[("x-label", &label), ("x-id", "3")],
        )
        .unwrap_err();
        assert!(error.contains("Expected raw bytes"), "{error}");
        let error = post(
            InvokeBody::Raw(vec![0]),
            &[("x-label", "main"), ("x-id", "3")],
        )
        .unwrap_err();
        assert!(error.contains("Not an app window"), "{error}");
    }

    #[test]
    fn no_other_window_reaches_the_broker() {
        // covers: apps.desktop-sandbox
        let app = app();
        let request = serde_json::json!({"request": {"type": "context"}});
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let error = invoke(&main, "tauri://localhost", "app_broker", request.clone())
            .unwrap_err()
            .to_string();
        assert!(error.contains("not allowed"), "main: {error}");
        let (viewer, url) = viewer(&app, "svc-1");
        let error = invoke(&viewer, &url, "app_broker", request)
            .unwrap_err()
            .to_string();
        assert!(error.contains("not allowed"), "svc-1: {error}");
    }

    /// A command registered but not declared is refused by the ACL ("not allowed by ACL") from the Ghostly
    /// window too: the app would build and the feature would silently never work.
    #[test]
    fn every_registered_command_is_declared_and_every_declared_one_registered() {
        let names = registered();
        let handled: BTreeSet<String> = names.iter().cloned().collect();
        let declared: BTreeSet<String> = declared().into_iter().collect();
        assert_eq!(handled.len(), names.len(), "a command registered twice");
        assert_eq!(
            handled.difference(&declared).collect::<Vec<_>>(),
            Vec::<&String>::new(),
            "registered in lib.rs but missing from build.rs COMMANDS (and the capability)"
        );
        assert_eq!(
            declared.difference(&handled).collect::<Vec<_>>(),
            Vec::<&String>::new(),
            "declared in build.rs but not registered in lib.rs"
        );
    }

    #[test]
    fn every_registered_command_is_allowed_from_the_ghostly_window() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        // `app_broker` is the app windows' alone (`no_other_window_reaches_the_broker`).
        for command in registered().into_iter().filter(|c| c != "app_broker") {
            // An empty payload: most commands refuse it for a missing argument,
            // which only happens once the command was found and allowed.
            let answer = invoke(&main, "tauri://localhost", &command, serde_json::json!({}));
            if let Err(error) = answer {
                let error = error.to_string();
                assert!(
                    !error.contains("not found") && !error.contains("not allowed"),
                    "{command}: {error}"
                );
            }
        }
    }

    #[test]
    fn a_contacts_app_cannot_call_any_command() {
        let app = app();
        let (viewer, url) = viewer(&app, "svc-1");
        for command in registered() {
            let error = invoke(&viewer, &url, &command, arguments())
                .expect_err(&command)
                .to_string();
            assert!(error.contains("not allowed"), "{command}: {error}");
        }
    }

    #[test]
    fn a_window_that_is_not_main_is_refused_even_when_a_capability_grants_it() {
        let app = app();
        // Loosened on purpose: every window may generate a key. `only_main` still says no.
        app.add_capability(
            tauri::ipc::CapabilityBuilder::new("loosened")
                .windows(["*"])
                .permission("allow-generate-enc-key"),
        )
        .unwrap();
        for label in ["svc-1", "main-2", "Main", "app-1"] {
            let (window, url) = viewer(&app, label);
            let error = invoke(&window, &url, "generate_enc_key", serde_json::json!({}))
                .unwrap_err()
                .to_string();
            assert!(
                error.contains("Not allowed from this window"),
                "{label}: {error}"
            );
        }
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        assert!(invoke(
            &main,
            "tauri://localhost",
            "generate_enc_key",
            serde_json::json!({})
        )
        .is_ok());
    }

    #[test]
    fn the_ghostly_window_on_a_remote_page_cannot_call_commands() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        for url in ["https://evil.example/", "http://127.0.0.1:1420/"] {
            let error = invoke(&main, url, "generate_enc_key", serde_json::json!({}))
                .unwrap_err()
                .to_string();
            assert!(error.contains("not allowed"), "{url}: {error}");
        }
    }

    #[test]
    fn the_ghostly_window_can() {
        let app = app();
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        assert!(invoke(
            &main,
            "tauri://localhost",
            "paired_native_close",
            serde_json::json!({"connectionId":0})
        )
        .is_ok());
        let key = invoke(
            &main,
            "tauri://localhost",
            "generate_enc_key",
            serde_json::json!({}),
        )
        .unwrap();
        assert_eq!(key.as_str().unwrap().len(), 43);
    }

    #[test]
    fn only_the_main_window_reaches_the_message_store_and_app_windows_are_refused() {
        let app = app();
        let request = serde_json::from_value(serde_json::json!({
            "app": "ana/chess", "title": "Chess", "entry": "<p>chess</p>",
        }))
        .unwrap();
        let app_label = app_sandbox::open(app.handle(), request).unwrap();
        let app_win = app.get_webview_window(&app_label).unwrap();
        let runner = format!("{}://localhost/", app_sandbox::SCHEME);
        let (svc_win, svc_url) = viewer(&app, "svc-msg");

        for (cmd, body) in [
            (
                "message_store_open",
                serde_json::json!({"space": "ghostly"}),
            ),
            (
                "message_store_write",
                serde_json::json!({"space": "ghostly", "messages": []}),
            ),
            (
                "message_store_query",
                serde_json::json!({"space": "ghostly", "query": {"op": "getAllChatSummaries"}}),
            ),
            (
                "message_store_delete",
                serde_json::json!({"space": "ghostly", "linkId": "c1"}),
            ),
            (
                "message_store_close",
                serde_json::json!({"space": "ghostly"}),
            ),
            (
                "message_store_drop",
                serde_json::json!({"space": "ghostly"}),
            ),
        ] {
            let err_app = invoke(&app_win, &runner, cmd, body.clone())
                .unwrap_err()
                .to_string();
            assert!(err_app.contains("not allowed"), "app {cmd}: {err_app}");
            let err_svc = invoke(&svc_win, &svc_url, cmd, body)
                .unwrap_err()
                .to_string();
            assert!(err_svc.contains("not allowed"), "svc {cmd}: {err_svc}");
        }

        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let space = format!("ipc_test_{}", std::process::id());
        let opened = invoke(
            &main,
            "tauri://localhost",
            "message_store_open",
            serde_json::json!({"space": space}),
        )
        .unwrap();
        assert_eq!(opened["migratedFromLegacy"], false);
        invoke(
            &main,
            "tauri://localhost",
            "message_store_write",
            serde_json::json!({
                "space": space,
                "messages": [{"linkId": "c1", "id": "m1", "timestamp": 1, "sender": "me", "text": "hello sqlite", "via": "datalink"}]
            }),
        )
        .unwrap();
        let rows = invoke(
            &main,
            "tauri://localhost",
            "message_store_query",
            serde_json::json!({"space": space, "query": {"op": "getMessages", "linkId": "c1"}}),
        )
        .unwrap();
        assert_eq!(rows[0]["text"], "hello sqlite");
        invoke(
            &main,
            "tauri://localhost",
            "message_store_drop",
            serde_json::json!({"space": space}),
        )
        .unwrap();
    }

    /// A contact's app window opened by the page before this one (another profile, or the same one before a reload)
    /// is served nothing more: the page there now would carry its requests over its own chat with that contact.
    #[test]
    fn a_new_page_closes_the_contacts_app_windows_the_page_before_opened() {
        let app = app();
        let peer = "a".repeat(52);
        viewer::open(
            app.handle(),
            peer.clone(),
            "atlas".into(),
            "ybndrfg8ejkmcpqx".into(),
            "Atlas".into(),
            None,
            None,
        )
        .unwrap();
        let url = format!("{}://atlas.{peer}.ybndrfg8ejkmcpqx/", viewer::SCHEME);
        let serve = || {
            let request = tauri::http::Request::builder()
                .uri(url.as_str())
                .body(Vec::new())
                .unwrap();
            tauri::async_runtime::block_on(viewer::handle(
                app.handle().clone(),
                "svc-0".into(),
                request,
            ))
            .status()
        };
        // Bound: the request goes to the page, which nobody here answers.
        assert_eq!(serve(), tauri::http::StatusCode::GATEWAY_TIMEOUT);
        page_started(app.handle());
        assert_eq!(serve(), tauri::http::StatusCode::FORBIDDEN);
    }

    /// A stored file the page before this one played (another profile's, or the same one before a reload) is served
    /// no more under its token: that page never closed it, and the page there now did not ask for it.
    #[test]
    fn a_new_page_closes_the_file_stream_tokens_the_page_before_got() {
        let app = app();
        let dir = std::env::temp_dir().join(format!("ghostly-page-stream-{}", std::process::id()));
        let files = file_store::FileStore::new(dir.clone());
        files.append("a", "f", 0, &[1, 2, 3]).unwrap();
        app.manage(file_stream::StreamGrants::default());
        let grants = app.state::<file_stream::StreamGrants>();
        let token = grants.open(&files, "a", "f", "video/mp4").unwrap();
        let serve = || {
            let request = tauri::http::Request::builder()
                .uri(format!("{}://localhost/{token}", file_stream::SCHEME))
                .body(Vec::new())
                .unwrap();
            file_stream::respond(&files, &grants, "main", &request).status()
        };
        assert_eq!(serve(), tauri::http::StatusCode::OK);
        page_started(app.handle());
        assert_eq!(serve(), tauri::http::StatusCode::NOT_FOUND);
        std::fs::remove_dir_all(dir).ok();
    }

    /// The Pubky sessions of the page before this one, which it never closed, are forgotten: their ids were its own.
    #[test]
    fn a_new_page_forgets_the_pubky_sessions_the_page_before_left_open() {
        let app = app();
        // A session is open once its first request is in; a bad address is refused before that.
        tauri::async_runtime::block_on(pubky_session::fetch(
            "session-000000000001".into(),
            "http://127.0.0.1:9/session".into(),
            "GET".into(),
            vec![],
            None,
        ))
        .ok();
        assert_eq!(pubky_session::open_sessions(), 1);
        page_started(app.handle());
        assert_eq!(pubky_session::open_sessions(), 0);
    }

    /// The Ghostly window closed on Linux or Windows ends the app. By the exit, Tauri has dropped the window and its
    /// page, so the close itself waits while the page is told to say goodbye. (A Mac hides the window instead.)
    #[cfg(not(target_os = "macos"))]
    #[test]
    fn closing_the_ghostly_window_lets_its_page_say_goodbye_before_the_app_exits() {
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};
        let app = mock_builder()
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .expect("app");
        let main = WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let exit = Arc::new(Mutex::new(None));
        let into = exit.clone();
        let mut closed = None;
        app.run(move |app, event| match event {
            // As a window manager closes it, once the loop runs.
            tauri::RunEvent::Ready => {
                closed = Some(Instant::now());
                main.close().unwrap();
            }
            // The mock runtime hands a window's close to the loop only, not to `on_window_event`.
            tauri::RunEvent::WindowEvent {
                label,
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => on_close_requested(
                &app.get_webview_window(&label).unwrap().as_ref().window(),
                &api,
            ),
            tauri::RunEvent::ExitRequested { .. } => {
                into.lock()
                    .unwrap()
                    .get_or_insert(closed.unwrap().elapsed());
            }
            _ => {}
        });
        let after = exit.lock().unwrap().expect("the app exits");
        assert!(
            DEPARTING.load(std::sync::atomic::Ordering::SeqCst),
            "the page was told to say goodbye"
        );
        assert!(
            after >= Duration::from_millis(DEPART_MS),
            "the app exited {after:?} after the close"
        );
    }

    /// The app's data folder, where WebKit keeps the Ghostly window's storage, is the user's alone at start: a folder
    /// a first launch makes and one an older build left at 0755.
    #[cfg(target_os = "linux")]
    #[test]
    fn the_data_folder_is_the_users_alone_from_the_first_launch() {
        use std::os::unix::fs::PermissionsExt;
        let mode =
            |path: &std::path::Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        let root = std::env::temp_dir().join(format!("ghostly-data-folder-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let fresh = root.join("fresh").join("app.ghostly.chat");
        keep_data_private(&fresh);
        assert_eq!(mode(&fresh), 0o700);
        let older = root.join("older").join("app.ghostly.chat");
        std::fs::create_dir_all(older.join("databases")).unwrap();
        std::fs::set_permissions(&older, std::fs::Permissions::from_mode(0o755)).unwrap();
        keep_data_private(&older);
        assert_eq!(mode(&older), 0o700);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A logout, a shutdown or `kill <pid>` sends SIGTERM: the app is asked to exit (`app.exit`, where the page says
    /// goodbye as on the window's close), not ended on the spot with all of that skipped.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_sigterm_asks_the_app_to_exit_as_its_window_s_close_does() {
        let (asked, quit) = std::sync::mpsc::channel();
        exit_on_signals(move || asked.send(()).unwrap());
        let sent = std::process::Command::new("kill")
            .args(["-TERM", &std::process::id().to_string()])
            .status()
            .unwrap();
        assert!(sent.success());
        quit.recv_timeout(std::time::Duration::from_secs(5))
            .expect("the app was asked to exit");
    }

    /// A logout sends SIGTERM and, right behind it, SIGHUP (logind's SendSIGHUP): the exit the first began goes on, as
    /// it did not when the SIGHUP counted as a second request and ended the process there and then. A second SIGTERM
    /// still does. Run in a process of its own (this test binary again), which those signals end.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_logout_s_sighup_behind_its_sigterm_leaves_the_exit_to_go_on() {
        const CHILD: &str = "GHOSTLY_TEST_SIGNALS_CHILD";
        let name = "tests::a_logout_s_sighup_behind_its_sigterm_leaves_the_exit_to_go_on";
        let send = |signal: &str| {
            std::process::Command::new("kill")
                .args([signal, &std::process::id().to_string()])
                .status()
                .unwrap();
        };
        if std::env::var_os(CHILD).is_some() {
            let (asked, quit) = std::sync::mpsc::channel();
            exit_on_signals(move || asked.send(()).unwrap());
            send("-TERM");
            quit.recv_timeout(std::time::Duration::from_secs(5))
                .expect("the app was asked to exit");
            send("-HUP");
            std::thread::sleep(std::time::Duration::from_millis(500));
            send("-TERM");
            std::thread::sleep(std::time::Duration::from_secs(5));
            return;
        }
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([name, "--exact", "--test-threads=1"])
            .env(CHILD, "1")
            .stdout(std::process::Stdio::null())
            .status()
            .unwrap();
        // 128 + SIGTERM: the second SIGTERM ended it. 128 + SIGHUP (129) was the SIGHUP.
        assert_eq!(status.code(), Some(143), "{status:?}");
    }

    #[test]
    fn a_held_close_takes_the_window_off_the_screen_at_once_and_closes_it_after_the_goodbye() {
        use std::sync::{Arc, Mutex};
        use std::time::{Duration, Instant};
        #[derive(Clone)]
        struct Seen(Arc<Mutex<Vec<(&'static str, Duration)>>>, Instant);
        impl Closing for Seen {
            fn hide(&self) {
                self.0.lock().unwrap().push(("hide", self.1.elapsed()));
            }
            fn close(&self) {
                self.0.lock().unwrap().push(("close", self.1.elapsed()));
            }
            fn exit(&self) {
                self.0.lock().unwrap().push(("exit", self.1.elapsed()));
            }
        }
        let seen = Seen(Arc::default(), Instant::now());
        let what =
            |seen: &Seen| -> Vec<_> { seen.0.lock().unwrap().iter().map(|(w, _)| *w).collect() };
        hold_close(seen.clone());
        // Before the goodbye's wait: the window is already gone from the screen, and not yet closed.
        assert_eq!(what(&seen), ["hide"]);
        std::thread::sleep(Duration::from_millis(DEPART_MS + 300));
        // The app goes with it, whatever other windows are open (agents#1069: an app's window kept it running). Only
        // this order is checked: the mock runtime's `request_exit` is unimplemented, so `app.exit` can't run in a test.
        assert_eq!(what(&seen), ["hide", "close", "exit"]);
        let all = seen.0.lock().unwrap().clone();
        assert!(all[1].1 >= Duration::from_millis(DEPART_MS), "{all:?}");
    }
}
