import type { FoundUpdate } from "../../../apps/ui/src/lib/updates";
import type { AttachMark, ClientMessage, PostedEvent } from "./shared/rpc";
import type { OidcPlatform } from "./proofs/oidc/providers";
import type { OidcWindow } from "./proofs/oidc/flow";
import type { AtprotoHost } from "./proofs/atproto/oauth";
import type { CallMedia } from "@ghostly/core";

/**
 * What differs between the places this peer runs. The extension keeps the
 * peer in an offscreen document and reaches it through extension messaging;
 * the web app runs it in the page. Everything else is shared.
 */
export interface EngineConnection {
  /** An engine call, or an ask for a chat's whole history (`HistoryRequest`). */
  send(request: ClientMessage): void;
}

/**
 * How a client finds a new version of itself and puts it in place. The web
 * app reloads the tab; an extension from the store reloads itself; an unpacked
 * extension can only point at the download. A host that leaves this out has no
 * updater, and the UI never mentions one.
 */
export interface UpdateSource {
  /** Where someone installing by hand should go. */
  downloadUrl: string;
  /** The newest published version, or null when this client already runs it. */
  check(): Promise<FoundUpdate | null>;
  /** Never called for `apply: "manual"`. `onProgress` is used where the platform reports it. */
  install(update: FoundUpdate, onProgress?: (fraction: number) => void): Promise<void>;
  /**
   * Calls `listener` when a file of this build is gone from the server (the web app's worker got a 404 for one), so
   * the app checks at once. Returns what stops listening. Left out where the host cannot tell.
   */
  onBuildGone?(listener: () => void): () => void;
  /**
   * Reloads the client where a part of it did not load. The web app's worker answers a plain reload with the build it
   * holds: once a file of that build is gone from the server, the new build takes over first. Left out where a plain
   * reload loads what the server has.
   */
  reload?(): Promise<void>;
}

export interface BrowserHost {
  version: string;
  /** Something the user should know about this client, shown in the sidebar. */
  notice?: string;
  /** Left out where this client has no way to learn about new versions. */
  updates?: UpdateSource;
  /**
   * Where this host frames mini-apps (WISP 1200): its runner page, served with the runner's policy as a header. Left
   * out where it runs none (the extension, until it gets its own runner).
   */
  appRunner?: string;
  /** The runner for apps granted `internet` (WISP 1200 · Permissions), under a policy that allows HTTPS and WSS. */
  appNetRunner?: string;
  /**
   * The host serves its runner itself, always with the runner's policy (Desktop: Rust's `ghostly-app` scheme, to app
   * windows only), so the page does not ask for its header. Left out where a web server serves it (it may be one
   * without the header).
   */
  appRunnerServed?: boolean;
  features: {
    /** Can this host reach web apps on the user's machine? A web page only can if they allow it with CORS. */
    shareLocalServices: boolean;
    /** Can this host show a contact's web app on an origin of its own? */
    openServices: boolean;
    /**
     * Does this host keep a contact's app's cookies in its own page (the web, WISP 701), where the app's script can
     * read none of them and the cookies its script sets never reach the app? Left out where the app's origin keeps
     * them as a browser does.
     */
    appCookiesInPage?: boolean;
    /** Can this host restart as another local profile (WISP 04)? The page's own peer, or the extension's offscreen one. */
    profiles?: boolean;
  };
  /**
   * Starts a new peer in place of one that stopped for good ("Clear all data"). Left out where the peer lives in the
   * page: reloading the page starts it again. The extension's peer outlives its pages, so it is restarted on purpose.
   */
  restartEngine?(): Promise<void>;
  /**
   * Reaches the peer. `onDisconnect` fires when it goes away; the client then connects again. `since`: the mark this
   * app's pages last mirrored (`AttachMark`), for a host whose peer sends each page what changed since (the extension).
   */
  connect(onMessage: (message: PostedEvent) => void, onDisconnect: () => void, since?: AttachMark): Promise<EngineConnection>;
  /**
   * Asks the user for access to a local origin, where the platform has such a thing: `originPattern` is the
   * extension's host pattern (`http://localhost/*`), `origin` the exact address with its port (`http://localhost:3400`),
   * which the desktop app has Rust ask about in a native dialog.
   */
  requestLocalAccess(originPattern: string, origin: string): Promise<boolean>;
  /**
   * Runs `task` (the share's `addService`, right after `requestLocalAccess` said yes) while no `forgetLocalAccess` or
   * `releaseUnusedLocalAccess`, from this page or another, can give `originPattern` back or take `origin` off the
   * allowed addresses; `origin` is allowed again there, next to its app. Resolves false without running it when the
   * access went back between the two: ask again. Left out where nothing gives access back under a share (Desktop keeps
   * one list per profile, in Rust).
   */
  withLocalAccess?(originPattern: string, origin: string, task: () => Promise<void>): Promise<boolean>;
  /**
   * May the peer reach `origin` for a contact now? The extension: only an address the person allowed in this browser
   * for this profile (not one that came with a restored or moved profile). Left out where nothing else is asked.
   */
  localAccessAllowed?(origin: string): Promise<boolean>;
  /**
   * The profile no longer shares any app at `origin` (desktop: off Rust's list of addresses it may reach; the extension
   * gives Chrome back `localAccessPattern(origin)` once no profile shares an app at that host, on any port).
   */
  forgetLocalAccess?(origin: string): Promise<void>;
  /**
   * A profile's shared apps all went at once ("Clear all data", a profile deleted): the host gives back the local
   * access no profile on this device still needs. The extension's host permissions are every profile's at once.
   */
  releaseUnusedLocalAccess?(): Promise<void>;
  /**
   * `tag` (`viewerTag` of this side's key for the chat) goes in the app's origin, so each profile's storage for it is its own.
   * `relayOnly`: Hide my IP from contacts is on, and the app loads nothing but its own origin while open
   * (`viewerServicePolicy`): a picture or script from a server the contact names would show it this device's address.
   */
  openService(peerPubKeyZ32: string, serviceId: string, tag: string, relayOnly: boolean): Promise<void>;
  /**
   * Erases what the contacts' apps opened from one chat (`tag`, as `openService` was given it) or by one profile
   * (`profile`, its id) kept on this device: their origins' storage, caches and worker. The web app clears its own
   * origins, Desktop has Rust clear its viewers' (`forget_service_origins`), the extension has Chrome clear its viewer
   * tabs' (`chrome.browsingData`).
   */
  forgetServices?(which: { tag: string } | { profile: string }): Promise<void>;
  /**
   * Opens a `lightning:` or `bitcoin:` link in a wallet on this device. Left out where a plain link
   * already does it (a web page); the desktop app and the extension have to hand it to the system.
   */
  openPaymentLink?(uri: string): Promise<void>;
  /**
   * Puts the app's window in or out of full screen. The desktop app on Linux has it: WebKitGTK's element full screen
   * aborts the app there, so the page fills the window with the video instead (apps/desktop/src/fullscreen.rs).
   */
  fullscreenWindow?(on: boolean): Promise<void>;
  /**
   * Hands a link to the system's share sheet, pointing at `anchor` (the button, in CSS pixels).
   * Resolves to false where the platform has no sheet to show; left out where the page's own Web
   * Share API is the way (a web page).
   */
  shareText?(text: string, anchor?: ShareAnchor): Promise<boolean>;
  /**
   * The clipboard's text, read by the platform itself, for a paste button the user just clicked.
   * Left out where the page's `navigator.clipboard.readText()` is the way (a web page, the
   * extension); the desktop app reads natively because WKWebView asks for a second click.
   */
  readClipboardText?(): Promise<string>;
  /**
   * Files copied in a file manager, or a picture, read by the platform itself for a paste whose event
   * carried neither files nor text (a webview that hides them from the page). Left out where the page
   * sees them in the paste event (a browser, WebKit on macOS).
   */
  readClipboardFiles?(): Promise<ClipboardFiles>;
  /**
   * Copies a secret (an invite, a device's link, a group's link, ecash) marked as sensitive: the Android app, whose
   * system shows every copy in a preview and whose keyboards keep a history of them, but neither for a sensitive one.
   * The page's own copy cannot mark it. Left out where the page's copy is the way.
   */
  copySecret?(text: string): Promise<void>;
  /**
   * Where calls get their media, when not from the page's own WebRTC. Ghostly Desktop on Linux: WebKitGTK has
   * no WebRTC there, and GStreamer runs the calls. Left out where the page has it.
   */
  callMedia?: CallMedia;
  /** Signing in with an OpenID Connect provider for an identity proof. Left out where the platform cannot. */
  oidc?: OidcHost;
  /** Signing in to the person's AT Protocol server (Bluesky or another PDS) for an identity proof. Left out where the platform cannot. */
  atproto?: AtprotoHost;
  /**
   * Whether a sign-in window of `oidc` or `atproto` that the app cannot close is still open: the extension's (Chrome
   * gives no way to close it), so a sign-in stopped in Ghostly tells the person to close it. Left out where `close()`
   * closes the window.
   */
  signInWindowOpen?(): boolean;
  /**
   * The identity lookups the UI runs itself, as the engine's (`NodeOptions.identityFetch`): Ghostly Desktop's, from
   * Rust, reaches public addresses only. Left out where the page's own fetch is the way.
   */
  identityFetch?: typeof fetch;
  /**
   * Opens Pubky Passport's authorize page (`https://passport.pubky.app/authorize#d=…`, the request in its fragment)
   * outside the app. The desktop app hands it to the system browser; left out where the page opens a popup itself.
   */
  openPubkyPassport?(url: string): Promise<void>;
  /**
   * A Pubky cookie session's requests to the homeserver, made outside the page with a cookie jar of their own: the
   * desktop app, whose WKWebView drops the homeserver's session cookie (a third-party one there). Left out where
   * the page's own fetch keeps it.
   */
  pubkyCookieSession?(): PubkyCookieSession;
  /**
   * Keeps the computer from sleeping while idle, or lets it sleep again ("Keep this computer awake", WISP 06 § User
   * experience): the desktop app, so a phone can take the profile over while the person is out. Resolves to whether
   * it is held now. Left out where the platform cannot (a web page, the extension). `files`: a file on its way is
   * (one of) the reasons; the Android app holds only for that, a foreground service with its notification, as Android
   * freezes an app out of sight otherwise.
   */
  keepAwake?(on: boolean, files: boolean): Promise<boolean>;
  /**
   * Keeps the app out of the system's app switcher picture while the app lock is on or a secret is on screen
   * (`on`), or lets it be taken again:
   * the Android app, whose switcher takes its picture before the page hears it is going, so the lock's cover comes too
   * late for it. Left out where the page's cover is enough.
   */
  hideFromSwitcher?(on: boolean): Promise<void>;
}

/** One approval's cookie session, outside the page: its cookies never reach the page, and `close` forgets them. */
export interface PubkyCookieSession {
  fetch(request: { url: string; method: string; headers: [string, string][]; body: Uint8Array | null }): Promise<{ status: number; headers: [string, string][]; body: Uint8Array }>;
  close(): void;
}

/** Where a share sheet points: the button that opened it, in CSS pixels from the page's top left. */
export interface ShareAnchor { x: number; y: number; width: number; height: number }

export interface OidcHost {
  platform: OidcPlatform;
  /**
   * Call it straight from the click: the web app opens its popup and the
   * extension asks for the `identity` permission before anything is awaited,
   * or the browser blocks them.
   */
  open(): Promise<OidcWindow>;
}

let current: BrowserHost | null = null;

/** Must be called before anything in `platform/` is used. */
export function setBrowserHost(host: BrowserHost): void {
  current = host;
}

export function getBrowserHost(): BrowserHost {
  if (!current) throw new Error("No browser host configured");
  return current;
}

/**
 * The extension's host permission for a local origin (`http://127.0.0.1:3400` is `http://127.0.0.1/*`): one host on
 * every port, as Chrome takes it. What `requestLocalAccess` asks for, and what the extension later gives back.
 */
export function localAccessPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

/** `releaseUnusedLocalAccess` of the host, where it has one: never throws. */
export async function releaseUnusedLocalAccessOf(): Promise<void> {
  await current?.releaseUnusedLocalAccess?.().catch(() => {});
}

/** `forgetServices` of the host, where it has one: never throws (no host, or one that failed, holds nothing up). */
export async function forgetServicesOf(which: { tag: string } | { profile: string }): Promise<void> {
  await current?.forgetServices?.(which).catch(() => {});
}

/**
 * One thing a paste brought, held by the platform: a file (its name) or a picture (no name: the page
 * names it). `read` hands its bytes a step at a time; `done` says the page has what it wants of
 * it (or gave up), so the platform lets its copy go: nothing is read after it.
 */
export interface ClipboardFile {
  name: string | null;
  size: number;
  mime: string | null;
  read(offset: number, length: number): Promise<Uint8Array>;
  done?(): void;
}

/**
 * What a paste or a drop the platform read brought, and the names of the files it left out: past the most one brings
 * (`pastLimit`), and not files or not seen (`leftOut`: a folder, one gone meanwhile).
 */
export type ClipboardFiles = ClipboardFile[] & { pastLimit?: string[]; leftOut?: string[] };
