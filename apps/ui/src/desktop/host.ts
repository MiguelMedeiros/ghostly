import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  DHT_POLL_INTERVALS,
  GhostlyHttpError,
  fromBase64,
  fromBase64Url,
  heldBackError,
  toBase64,
  toBase64Url,
  type Identity,
  type DiscoveryChange,
  type DiscoveryStatus,
  type CallMedia,
  type GhostRecord,
  type LocalFetch,
  type PkarrRequestOptions,
  type PkarrTransport,
  type SignedPacket,
  type TurnConditions,
  type TurnSourceAnswer,
  type TurnSourcePut,
  setLinkTraceSink,
  viewerResponseHeaders,
  viewerTag,
} from "@ghostly/core";
import type { EngineServer } from "@ghostly/browser/engine/server";
import { createInPageHost } from "@ghostly/browser/inPageHost";
import { defaultWalletsAllowed } from "@ghostly/browser/platform/walletSetupSwitch";
import { getIdentifier } from "@tauri-apps/api/app";
import type { ClipboardFile, ClipboardFiles, PubkyCookieSession } from "@ghostly/browser/host";
import { followPlatformDrags, type ChosenDrop } from "../lib/pastedFiles";
import type { NodeOptions } from "@ghostly/browser/engine/node";
import { createIrohEndpoint, createHyperEndpoint } from "./nativeTransports";
import { desktopUpdates } from "./updates";
import { desktopHoldFetch } from "./holdFetch";
import { desktopIdentityFetch } from "./identityFetch";
import { desktopLnurlFetch } from "./lnurlFetch";
import { desktopGroupCallFetch } from "./groupCallFetch";
import { desktopOidc } from "./oidc";
import { desktopAtprotoHost } from "./atproto";
import { appCommandForKey, isAppCommand, sendAppCommand } from "../lib/appCommands";
import { setAppMenuSink } from "../lib/appMenu";
import { nativeCallOptions, nativeDevices, type NativeCallSupport } from "./nativeCalls";
import { setDeviceSource } from "../lib/mediaDevices";
import { setAppBadgeTarget } from "../lib/appBadge";
import { setSoundsRelease, type SoundsRelease } from "../lib/sounds";
import { knownErrorText } from "../lib/errorText";
import { english } from "../lib/english";
import { loadSettings } from "../lib/settings";
import { chatNamesForPeer, getPrefix } from "../lib/storage";
import { translatorFor } from "../locales";
import type { Translate } from "../locales/translate";
import { webkitGtkSoundsRelease } from "../lib/webkitGtk";
import { dockBadge } from "./dockBadge";
import { engine } from "@ghostly/browser/platform/engine";
import {
  createDesktopSqliteStoragePort,
  dropDesktopSqliteSpace,
  readDesktopSqliteMessagesIfPresent,
  registerExternalMessagesReader,
  type DesktopSqliteInvoke,
} from "@ghostly/browser/platform/desktopSqliteStorage";
import { fileSpace, registerFileBytes } from "@ghostly/browser/shared/fileBytes";
import { registerMessageSpaceDropper } from "@ghostly/browser/shared/idb";
import { NativeFileBytes, type NativeInvoke } from "@ghostly/browser/shared/fileBytesNative";
import { setWindowThemeSink } from "../lib/windowTheme";
import { hostErrorText, serviceFraming, setServiceWindowsCloser } from "../lib/serviceWindows";
import { setNameStepUnderTest } from "../lib/nameStep";
import { appsTestFetch } from "./appsTestFetch";
import { appsPlatform } from "../lib/apps/flag";
import { builtInAppOption } from "../lib/apps/builtIns";
import { androidApp } from "../lib/touchOnly";
import { activeProfileId } from "../lib/profiles";
import { openedServices, type Opened } from "../lib/openedServices";
import { appInput } from "../lib/apps/open";

/**
 * Ghostly Desktop runs the same peer as the browser clients, in its WebView,
 * with Rust doing what a WebView cannot: talk to the Mainline DHT, reach web
 * apps on this machine, and give a contact's web app a window of its own.
 */

/** How often, at most, Rust is asked how Pkarr is doing: after reads and writes, which come in bursts. */
const STATUS_EVERY_MS = 2_000;

/**
 * Pkarr through the Rust client: the Mainline DHT read directly, the relays in Settings written to (browser
 * contacts read only relays), and read from too when "Also use Pkarr relays" is on.
 */
export function createTauriTransport(): PkarrTransport {
  let status: DiscoveryStatus | undefined;
  let askedAt = 0;
  let later: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<(change?: DiscoveryChange) => void>();
  // What the connection panel shows, asked of Rust now and then; listeners hear of a relay tripping or recovering, and
  // of the path changing (no change named: the panel shows it, links do nothing). A read before any path is known is
  // asked about at once: a new chat's first writes (an inviter's first envelope, a joiner's claim) go before its first
  // reads, and the pair can be live within a second of those. Any other read or write within 2 s of the last ask is asked
  // about when the 2 s are up, as it may be the last for a while.
  let asks = 0;
  const refresh = (read = false) => {
    // A last ask that reads as ahead (the clock was set back since) is as good as 2 s old: it held the next one as long.
    const since = Date.now() - askedAt;
    const wait = (read && !status?.path) || since < 0 ? 0 : STATUS_EVERY_MS - since;
    if (wait > 0) { later ??= setTimeout(() => { later = null; refresh(); }, wait); return; }
    askedAt = Date.now();
    const ask = ++asks;
    void invoke<DiscoveryStatus>("pkarr_status").then((next) => {
      // An answer to an older ask, come after a newer one's.
      if (ask < asks && status) return;
      const health = (s?: DiscoveryStatus) => JSON.stringify(s?.relays.map((r) => [r.relay, r.state]) ?? []);
      const changed = health(next) !== health(status);
      const moved = JSON.stringify(next.path) !== JSON.stringify(status?.path ?? null);
      // A relay that was failing answers again: links look and publish now rather than at their pace.
      const recovered = !!status && next.relays.some((r) => r.state === "ok" && status!.relays.some((was) => was.relay === r.relay && was.state !== "ok"));
      status = next;
      if (changed) for (const listener of listeners) listener(recovered ? "recovered" : "tripped");
      else if (moved) for (const listener of listeners) listener();
    }).catch(() => {});
  };
  return {
    // A publish Rust held back for the relays' rate limits (beside relays left alone for failing) is a wait, as the
    // browser clients' (`heldBackError`): links and groups try again then, and show nothing wrong meanwhile.
    async publish(identity: Identity, records: GhostRecord[]) {
      try { await invoke("publish_records", { seedB64: identity.seedB64, records }); } catch (error) { throw heldBackError(error); } finally { refresh(); }
    },
    async publishPayload(pubKeyZ32: string, payload: Uint8Array) {
      await invoke("publish_signed_packet", { publicKeyZ32: pubKeyZ32, payloadB64: toBase64Url(payload) }).catch((error: unknown) => { throw heldBackError(error); });
    },
    async resolve(pubKeyZ32: string, options?: PkarrRequestOptions): Promise<SignedPacket | null> {
      // A look that can wait goes to the DHT alone and waits for its lookup.
      const packet = await invoke<{ timestamp_micros: string; records: GhostRecord[] } | null>("resolve_records", {
        publicKeyZ32: pubKeyZ32,
        background: !!options?.background,
        urgent: !!options?.urgent,
      }).finally(() => refresh(true));
      // Rust verified the signature while resolving.
      return packet && { pubKeyZ32, timestampMicros: BigInt(packet.timestamp_micros), records: packet.records };
    },
    // The turn record's own path (WISP 06 § Publishing and reading), in Rust (`turn_network.rs`): the DHT itself and
    // every relay are read, each put goes out on its source's condition (`cas` on the DHT), and nothing is retried.
    async turnRead(pubKeyZ32: string, options?: { timeoutMs?: number }): Promise<TurnSourceAnswer[]> {
      const answers = await invoke<{ source: string; answered: boolean; payloads: string[]; sequences?: string[]; stale?: boolean; detail?: string }[]>("turn_read", { publicKeyZ32: pubKeyZ32, ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
      return answers.map(({ source, answered, payloads, sequences, stale, detail }) =>
        ({ source, answered, payloads: payloads.map(fromBase64Url), ...(sequences?.length ? { sequences } : {}), ...(stale ? { stale: true } : {}), ...(detail ? { detail } : {}) }));
    },
    // The profile has a device set: the turn's own DHT node is made and joins, ahead of the first read.
    turnWarm: () => invoke<void>("turn_warm"),
    turnPut(pubKeyZ32: string, payload: Uint8Array, conditions: TurnConditions): Promise<TurnSourcePut[]> {
      return invoke<TurnSourcePut[]>("turn_put", { publicKeyZ32: pubKeyZ32, payloadB64: toBase64Url(payload), conditions });
    },
    describe: () => ({ protocol: "Mainline DHT (BEP44) — Direct UDP", relays: [] }),
    networkChanged() {
      void invoke("pkarr_network_changed").then(() => {
        askedAt = 0; refresh();
        for (const listener of listeners) listener("recovered");
      }).catch(() => {});
    },
    // `dhtDirect: false` (Hide my IP from contacts): Rust closes its DHT nodes, and reads and writes go to the relays.
    configure({ relays, readRelays, dhtDirect }) {
      void invoke("set_pkarr_relays", { relays, readRelays, ...(dhtDirect !== undefined ? { dhtDirect } : {}) }).then(() => { askedAt = 0; refresh(); }).catch(() => {});
    },
    discovery: () => status ?? { path: null, relays: [] },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The language the page is shown in now (`<html lang>`, lib/documentLanguage.ts), for a native dialog Rust words
 * itself (`local_access.rs`): the page names the language, never the words.
 */
const dialogLanguage = () => document.documentElement.lang;

/**
 * The WebView may not talk to localhost (CSP, CORS); Rust may, and only to
 * loopback addresses this profile's person allowed (`local_service_allow`),
 * without following redirects. The Rust request cannot be aborted, so this
 * settles only when it does: the host counts it toward the peer's limit until
 * then.
 */
const tauriLocalFetch: LocalFetch = async (request) => {
  request.signal.throwIfAborted();
  const response = await invoke<{ status: number; headers: [string, string][]; body_b64: string }>("local_fetch", {
    space: fileSpace(),
    url: request.url,
    method: request.method,
    headers: request.headers,
    bodyB64: request.body ? toBase64(request.body) : null,
    lang: dialogLanguage(),
  });
  const body = fromBase64(response.body_b64);
  return {
    status: response.status,
    headers: response.headers,
    body: body.length > 0 ? [body] : null,
  };
};

/**
 * A Pubky cookie session (Pubky Ring's approval) through Rust: WKWebView drops the homeserver's session cookie, a
 * third-party one in the page, so the homeserver refused every write. Rust keeps this approval's cookies in a jar of
 * its own (`pubky_session`), which `close` drops; the page never sees them.
 */
const pubkyCookieSession = (): PubkyCookieSession => {
  const session = toBase64Url(crypto.getRandomValues(new Uint8Array(18)));
  return {
    async fetch(request) {
      const answer = await invoke<{ status: number; headers: [string, string][]; body_b64: string }>("pubky_session_fetch", {
        session,
        url: request.url,
        method: request.method,
        headers: request.headers,
        bodyB64: request.body ? toBase64(request.body) : null,
      });
      return { status: answer.status, headers: answer.headers, body: fromBase64(answer.body_b64) };
    },
    close: () => void invoke("pubky_session_close", { session }).catch(() => {}),
  };
};

export interface ServiceRequest {
  id: number;
  peer: string;
  service: string;
  method: string;
  path: string;
  headers: [string, string][];
  body_b64: string | null;
}

const VIEWER_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface ServiceWindowResponse {
  status: number;
  headers: [string, string][];
  body_b64: string;
}

/**
 * The answer a service window gets for one request: the contact's, over the data link, with only the headers a
 * viewer serves (`viewerResponseHeaders`), or a short page saying why there is none, in `t`'s language. An error the
 * app does not know is said as a failed request only: the engine's own English goes to the console, not to the page.
 * `app`: the service's name, for the page the contact's machine answered in place of their app (`hostErrorText`).
 */
export async function answerServiceWindow(server: Pick<EngineServer, "ready" | "node">, payload: ServiceRequest, t: Translate = english, app = payload.service): Promise<ServiceWindowResponse> {
  try {
    await server.ready;
    const answer = await server.node.request(payload.peer, payload.service, {
      method: payload.method,
      path: payload.path,
      headers: payload.headers,
      body: payload.body_b64 ? fromBase64(payload.body_b64) : null,
      maxResponseBytes: VIEWER_MAX_RESPONSE_BYTES,
    });
    const body = await answer.bytes();
    const hostError = hostErrorText(answer.headers, app, t);
    if (hostError !== null) return { status: answer.status, headers: [["content-type", "text/plain; charset=utf-8"]], body_b64: toBase64(new TextEncoder().encode(hostError)) };
    return { status: answer.status, headers: viewerResponseHeaders(answer.headers), body_b64: toBase64(body) };
  } catch (error) {
    const gone = error instanceof GhostlyHttpError && ["unreachable", "timeout", "closed", "offline"].includes(error.code);
    if (!gone) console.warn("Service window request failed:", error);
    const text = gone ? t("services.window.unreachable") : knownErrorText(error, t) ?? t("services.window.failed");
    return {
      status: gone ? 503 : 502,
      headers: [["content-type", "text/plain; charset=utf-8"]],
      body_b64: toBase64(new TextEncoder().encode(text)),
    };
  }
}

/**
 * A contact's app this device opened in a viewer window, by what names its origin (`ghostly-svc://<service>.<peer>.<tag>`);
 * with no service and no contact, a chat whose apps may have opened before this list was kept, and every origin of it.
 */
export interface OpenedServiceWindow extends Opened { service?: string; peer?: string }
/** A service id or a key as `viewer.rs` takes them (`is_label_safe`); a tag is `viewerTag`'s 16 characters of z-base-32. */
const SERVICE_LABEL = /^[A-Za-z0-9-]{1,64}$/;
const TAG = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{16}$/;
export const openedServiceWindows = openedServices<OpenedServiceWindow>(
  (o) => TAG.test(o.tag as string) && (Object.keys(o).length === 2
    || typeof o.service === "string" && SERVICE_LABEL.test(o.service) && typeof o.peer === "string" && SERVICE_LABEL.test(o.peer)),
  (a, b) => a.service === b.service && a.peer === b.peer && a.tag === b.tag,
);

/**
 * What the contacts' apps opened from one chat or by one profile kept on their origins, forgotten by Rust
 * (`forget_service_origins`): their windows close, and each origin cleared leaves the list. One Rust did not clear (it
 * failed, or this platform clears none yet) stays on it, for the next clear. A deleted chat goes whole too: an app it
 * opened before the list was kept is on no list.
 */
export function forgetServiceWindows(which: { tag: string } | { profile: string }): Promise<void> {
  if ("tag" in which && TAG.test(which.tag) && !androidApp()) openedServiceWindows.note({ profile: activeProfileId(), tag: which.tag });
  return openedServiceWindows.forget(which, async ({ service, peer, tag }) =>
    (await invoke<boolean[]>("forget_service_origins", { origins: [service === undefined ? { tag } : { service, peer, tag }] }))[0] === true);
}

/**
 * Each chat the profile has, noted once (the profile's own mark says so): the apps its chats opened before the list
 * was kept go with Delete chat, Clear all data and Delete profile, which by then no longer know its chats. Once the
 * engine loaded them all (`transfersRestored`): a state it sends while it starts may list only some. Then, at each
 * start, those of chats and groups gone since go (`forgetServicesOfChatsGone`).
 */
function noteChatsOnce(): void {
  const mark = () => `${getPrefix()}services_chats_noted`;
  const stop = engine.subscribe(() => {
    const state = engine.state;
    if (!state?.transfersRestored) return;
    stop();
    const profile = activeProfileId();
    const tags = new Set([...state.links, ...(state.edges ?? [])].map((link) => viewerTag(link.myPubKeyZ32)));
    try {
      if (!localStorage.getItem(mark())) {
        for (const tag of tags) openedServiceWindows.note({ profile, tag });
        localStorage.setItem(mark(), "1");
      }
    } catch { /* storage full: noted at the next start */ }
    forgetServicesOfChatsGone(profile, tags);
  });
}

/**
 * The apps of the profile's chats and groups no longer here (`tags`: the `viewerTag` of each it has, every one of them),
 * gone while no page saw them go (closed or stopped in between): their origins are cleared and their windows close, as
 * the web app's `forgetServicesOfChatsGone` does at its start.
 */
function forgetServicesOfChatsGone(profile: string, tags: ReadonlySet<string>): void {
  for (const tag of openedServiceWindows.gone(profile, tags)) void forgetServiceWindows({ tag }).catch(() => {});
}

/** `t()` in the profile's language, as it is now. */
const profileT = (): Translate => translatorFor(loadSettings().language);

/** The name each contact's app had when its window opened, by `<peer> <service>`. */
const openedNames = new Map<string, string>();

/**
 * The name a contact gave the app a window shows: as the chat lists it now, else as it was when the window opened.
 * Their machine says they took it back (`services.window.unshared`) just when the chat no longer lists it.
 */
function serviceWindowName(peer: string, service: string): string | undefined {
  return engine.linkByPeer(peer)?.peerServices?.find((s) => s.id === service)?.name ?? openedNames.get(`${peer} ${service}`);
}

/** Requests from a service window arrive here and leave over the contact's data link. */
function serveServiceWindows(server: EngineServer): void {
  void listen<ServiceRequest>("ghostly-svc-request", async ({ payload }) => {
    const response = await answerServiceWindow(server, payload, profileT(), serviceWindowName(payload.peer, payload.service));
    await invoke("service_respond", { id: payload.id, response });
  });
}

/**
 * WKWebView opens about 46 WebRTC connections in one page, and no more (WISP 902 · Group Mesh § Cost per member): on a
 * Mac, groups and 1:1 chats over WebRTC hold at most 40, and the rest stay for calls. WebKitGTK (Linux) has no WebRTC in the page,
 * and WebView2 (Windows) no limit this low.
 */
export const MAC_PEER_BUDGET = 40;
export function macPeerBudget(agent = typeof navigator === "undefined" ? "" : navigator.userAgent): { peerBudget?: number } {
  return /Macintosh|Mac OS X/.test(agent) && !/iPhone|iPad/.test(agent) ? { peerBudget: MAC_PEER_BUDGET } : {};
}

/**
 * Whether the sounds' audio output is suspended between sounds (apps/ui/src/lib/sounds.ts). WebKitGTK before 2.52
 * holds the page inside an `AudioContext.resume()` that follows a `suspend()` (0.5 s, then 5 to 16 s; 2.52 resumes in
 * milliseconds), so there it stays running. `webkit`: the WebKitGTK Rust reports (`webkit_version`), null while unknown.
 * WKWebView (macOS) and WebView2 (Windows) resume at once.
 */
export function soundsRelease(webkit: readonly number[] | null, agent = typeof navigator === "undefined" ? "" : navigator.userAgent): SoundsRelease {
  if (!/Linux/.test(agent) || /Android/.test(agent)) return "suspend";
  return webkitGtkSoundsRelease(webkit);
}

/**
 * New Chat and Settings from outside the page. On a Mac they are the app menu's items (Cmd+N, Cmd+,), which Rust
 * sends as `app-command` (apps/desktop/src/app_window.rs). Linux and Windows have no menu bar: there the page takes
 * Ctrl+N and Ctrl+, itself. The Mac leaves the keys to the menu, so a press runs once.
 */
export function listenForAppCommands(agent = typeof navigator === "undefined" ? "" : navigator.userAgent): void {
  void listen<unknown>("app-command", ({ payload }) => { if (isAppCommand(payload)) sendAppCommand(payload); }).catch(() => {});
  if (/Macintosh|Mac OS X/.test(agent)) return;
  window.addEventListener("keydown", (event) => {
    const command = appCommandForKey(event);
    if (!command) return;
    event.preventDefault();
    sendAppCommand(command);
  });
}

/** The bundle id of the Desktop builds the e2e tests drive (apps/desktop/tauri.e2e.conf.json), and of their copies. */
const E2E_IDENTIFIER = "tools.ghostly.e2e";

/**
 * Whether an e2e suite runs this app: the macOS e2e build's bundle id, or `GHOSTLY_E2E=1` from any e2e launcher (Rust's
 * `under_test`). The Linux Desktop e2e runs the real bundle id, and the app's own test driver sets no
 * `navigator.webdriver`, so those runs rely on the environment.
 */
export async function desktopUnderTest(): Promise<boolean> {
  if ((await getIdentifier()).startsWith(E2E_IDENTIFIER)) return true;
  return await invoke<boolean>("under_test");
}

/**
 * Mini-apps (WISP 1200) on this app: on Desktop they run in windows of their own on Rust's `ghostly-app` scheme, which
 * serves the runner with its policy (apps/desktop/src/app_sandbox.rs): one address, the policy chosen by what the
 * person granted. The engine has them by the build's flag (`APPS_ENABLED`); the e2e suite's build (VITE_APPS_TEST,
 * fixed when the build is made) has them whatever the flag, and reads its test store. Desktop on Windows and the Android app have none yet (`appsPlatform` false), whatever the
 * build: no runner, and the engine told so, so no `apps/1` is offered to contacts.
 */
export function desktopApps(runsApps: boolean) {
  if (!runsApps) return { host: {}, node: { apps: false } };
  return {
    host: { appRunner: "ghostly-app://localhost/", appNetRunner: "ghostly-app://localhost/", appRunnerServed: true },
    // The apps that come with Ghostly are files of the application (`builtInAppOption`).
    node: { ...builtInAppOption(), ...(import.meta.env.VITE_APPS_TEST === "1" ? { apps: true, appFetch: appsTestFetch() } : {}) },
  };
}

/** A file Rust put on its paste shelf (a paste's, a drop's): read by token, never by path. */
interface ShelvedItem { token: string; name: string | null; size: number; mime: string | null }
/** What a paste or a drop brought onto the shelf, and the names of the files Rust left out of it. */
interface Shelved { items: ShelvedItem[]; pastLimit: string[]; leftOut: string[] }

/** Shelved files as the page reads them. Once read (or not), Rust lets them go (`incoming_share_done`). */
function shelved({ items, pastLimit, leftOut }: Shelved): ClipboardFiles {
  const files: ClipboardFile[] = items.map(({ token, ...item }) => ({
    ...item,
    read: async (offset: number, length: number) => {
      const bytes = await invoke<ArrayBuffer | number[]>("read_pasted_bytes", { token, offset, length });
      return bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes);
    },
    done: () => void invoke("incoming_share_done", { tokens: [token] }).catch(() => {}),
  }));
  return Object.assign(files, { pastLimit, leftOut });
}

/**
 * `calls`: what Rust says about calls on this machine (`nativeCallSupport`), for `nativeCallOptions`. It may still be
 * coming: on Linux it starts GStreamer, 0.6 s on a first launch, and the page is drawn meanwhile. The engine starts
 * once it is there, since it tells contacts whether this app takes calls.
 */
export function createDesktopHost(version: string, calls: NativeCallSupport | null | Promise<NativeCallSupport | null> = null) {
  // The title bar follows the app's Light / Dark choice (null: the system's). On a Mac this is the app's appearance, so
  // the page's `prefers-color-scheme` follows it too, and comes back to the system's with System.
  setWindowThemeSink((value) => void invoke("plugin:window|set_theme", { label: "main", value }).catch(() => {}));
  // The Mac menu bar's titles in the app's language (`set_menu_titles`; Linux and Windows have no menu bar, and the
  // command does nothing there).
  setAppMenuSink((titles) => void invoke("set_menu_titles", { titles }).catch(() => {}));
  // Every step of a link's way to a live connection goes to the app's log (see `diagnostic_log`), so a
  // pairing that took long can be read back afterwards, step by step.
  setLinkTraceSink((line) => void invoke("diagnostic_log", { line: `link ${line}` }).catch(() => {}));
  // A contact's app windows close when the profile locks; Rust closes them itself when this page is replaced.
  setServiceWindowsCloser(() => void invoke("close_service_windows").catch(() => {}));
  // The person's taps and keys in one of them go to the contact's page, never here: Rust hears them from the system,
  // which no page can fake, and says so, so the lock screen counts them and does not lock them out mid-use.
  void listen("ghostly-svc-input", () => appInput());
  listenForAppCommands();
  // Kept running until Rust says which WebKitGTK this is: a sound before the answer must not freeze the page.
  setSoundsRelease(soundsRelease(null));
  void invoke<number[] | null>("webkit_version").then((webkit) => setSoundsRelease(soundsRelease(webkit))).catch(() => {});
  // A new profile asks for a name; never under an e2e suite, which runs no automated browser here (desktopUnderTest).
  setNameStepUnderTest(desktopUnderTest);
  // Files sent and received are real files in the app's data folder, written and read through Rust. Android's IPC is
  // JSON only: there the bytes go as base64url.
  registerFileBytes("native", async () => new NativeFileBytes(invoke as NativeInvoke, { jsonIpc: androidApp() }), true);
  const sqliteInvoke = invoke as DesktopSqliteInvoke;
  const desktopSqliteOn = () => typeof window !== "undefined" && "__TAURI_INTERNALS__" in window && !androidApp();
  if (!androidApp()) {
    registerMessageSpaceDropper((space) => dropDesktopSqliteSpace(sqliteInvoke, space));
    registerExternalMessagesReader((space) => (desktopSqliteOn() ? readDesktopSqliteMessagesIfPresent(sqliteInvoke, space) : Promise.resolve(null)));
  }
  const desktopStorage = androidApp() ? undefined : createDesktopSqliteStoragePort({ invoke: sqliteInvoke, available: desktopSqliteOn });
  // The unread count, as the web app's icon has it (muted chats left out), on the Dock icon.
  setAppBadgeTarget(dockBadge());
  // WebKitGTK names another app's dragged files to the page by their address only: Rust says when such a drag is over
  // the window and holds the files of its drop, which the page reads as a paste's (Linux; elsewhere it never says). On a
  // chat Rust picks them on the page's file input instead: read from the disk as they are sent, as + → Document's.
  const draggedOver = followPlatformDrags(async () => shelved(await invoke<Shelved>("read_dropped_files")), window,
    () => invoke<ChosenDrop>("choose_dropped_files"));
  void listen<boolean>("file-drag", ({ payload }) => draggedOver(payload === true)).catch(() => {});
  // Android opens no contact's app (`viewer` is Desktop's).
  if (!androidApp()) noteChatsOnce();
  const apps = desktopApps(appsPlatform());
  const node: NodeOptions = { ...(desktopStorage && { storage: desktopStorage }), nativeTransports: { "iroh/1": createIrohEndpoint, "hyperdht/1": createHyperEndpoint }, nativeIrohRelays: true, transport: createTauriTransport(), pollIntervals: DHT_POLL_INTERVALS, localFetch: tauriLocalFetch, platform: "desktop", invoke,
    // Wake-ups go from Rust: push services answer without CORS, which a WebView would enforce (WISP 401 § Wake-up push).
    pushSend: (request) => invoke<number>("push_send", { url: request.url, headers: Object.entries(request.headers), body: toBase64Url(request.body) }),
    // A Lightning address service, its redirects and its callback are asked from Rust, on public addresses only.
    lnurlFetch: desktopLnurlFetch(invoke),
    // A group's call node, the same way: a node the group's admin points at this network is not reached.
    groupCallFetch: desktopGroupCallFetch(invoke),
    // Held items are read from the contact's storage on public addresses only, which Rust checks and a WebView cannot.
    holdFetch: desktopHoldFetch(invoke),
    // A contact's identity proof and public data, the same way: a name the contact points at this network is not reached.
    identityFetch: desktopIdentityFetch(invoke),
    // A new profile gets its default Mainnet wallets; never under an e2e suite (desktopUnderTest).
    defaultWallets: defaultWalletsAllowed(desktopUnderTest),
    ...apps.node, ...macPeerBudget() };
  let callMedia: CallMedia | undefined;
  const heard = (said: NativeCallSupport | null) => {
    const options = nativeCallOptions(said);
    Object.assign(node, options.node);
    callMedia = options.callMedia;
    // Native calls capture and play in Rust: the microphones, cameras and speakers to choose from are GStreamer's.
    if (callMedia) setDeviceSource(nativeDevices);
  };
  const callsKnown = calls instanceof Promise ? calls.then(heard) : heard(calls);
  const host = createInPageHost({
    version,
    features: { shareLocalServices: true, openServices: true, profiles: true },
    updates: desktopUpdates,
    ...apps.host,
    node,
    onServer: serveServiceWindows,
    oidc: desktopOidc,
    // Not in the Android app yet (no redirect the phone receives): Bluesky is not offered there.
    atproto: desktopAtprotoHost(),
    // A WebView cannot hand a lightning: or bitcoin: link to the system; Rust does, for those two schemes only.
    openPaymentLink: (uri) => invoke("open_payment_link", { url: uri }),
    fullscreenWindow: (on) => invoke("plugin:window|set_fullscreen", { label: "main", value: on }),
    // Passport in the system browser: the SDK's relay brings the approval back either way.
    openPubkyPassport: (url) => invoke("open_pubky_passport", { url }),
    // Ring's cookie session: its homeserver requests through Rust, which keeps the cookie WKWebView drops.
    pubkyCookieSession,
    // "Keep this computer awake" (WISP 06): Rust holds the system's own sleep assertion, and it ends with the app. On
    // Android a foreground service while files move (`files`).
    keepAwake: (on, files) => invoke<boolean>("keep_awake", { on, files }),
    // Android's switcher takes its picture before the page hears it is going: with the lock on, the app keeps out of it.
    ...(androidApp() && { hideFromSwitcher: (on: boolean) => invoke<void>("hide_from_switcher", { on }) }),
    // WKWebView has no Web Share API; the system's share sheet is shown by Rust (macOS; elsewhere false: the page copies).
    shareText: (text, anchor) => invoke<boolean>("share_text", { text, anchor }),
    // WKWebView's readText() shows a "Paste" callout that needs a second click; Rust reads the text (main window only, bounded).
    readClipboardText: () => invoke<string>("read_clipboard_text"),
    // A paste the webview showed the page nothing of (no files, no text): Rust looks for copied files or a picture.
    // Their bytes stay in Rust, read by token; the page never names a path. Once the page has them, Rust lets them
    // go (`incoming_share_done`, named after a share, takes a paste's tokens too): a pasted picture's PNG is not kept.
    readClipboardFiles: async () => shelved(await invoke<Shelved>("read_clipboard_files")),
    // The WebView's copy cannot mark one sensitive, and every system keeps copies somewhere: Android's preview and
    // keyboards, Windows' clipboard history and cloud clipboard, clipboard managers on macOS and Linux. A secret (an
    // invite, a device's link, ecash) is copied natively, marked so (Kotlin on Android, arboard on Desktop).
    copySecret: (text: string) => invoke<void>("copy_secret", { text }),
    // Rust asks in a native dialog naming the exact address (the page can neither draw nor answer it), and keeps the
    // answer per profile: `local_fetch` reaches only an address allowed there. The dialog is in the page's language.
    requestLocalAccess: (_pattern, origin) => invoke<boolean>("local_service_allow", { space: fileSpace(), origin, lang: dialogLanguage() }),
    forgetLocalAccess: (origin) => invoke<void>("local_service_forget", { space: fileSpace(), origin }),
    async openService(peerPubKeyZ32, serviceId, tag, relayOnly) {
      const service = engine.linkByPeer(peerPubKeyZ32)?.peerServices?.find((s) => s.id === serviceId);
      if (service?.name) openedNames.set(`${peerPubKeyZ32} ${serviceId}`, service.name);
      // Noted first: what the app keeps on its origin goes with the chat, its data or its profile (`forgetServices`).
      // Android opens none (`viewer` is Desktop's).
      if (!androidApp()) openedServiceWindows.note({ profile: activeProfileId(), tag, service: serviceId, peer: peerPubKeyZ32 });
      const t = profileT();
      // Its window is titled "<title> — Ghostly": the title says whose app it is, never the contact's name for it alone.
      const { label } = serviceFraming(service?.name ?? serviceId, chatNamesForPeer(peerPubKeyZ32), peerPubKeyZ32, t);
      // Rust says `unreachable` itself for a request this page never answered: the sentence goes with the window. With
      // Hide my IP from contacts on, its pages load nothing but their own origin (`SERVICE_CSP_RELAY_ONLY`).
      await invoke("open_service_window", { peer: peerPubKeyZ32, service: serviceId, tag, title: label, unreachable: t("services.window.unreachable"), relayOnly });
    },
    forgetServices: forgetServiceWindows,
  });
  const connect = host.connect;
  return Object.defineProperties(host, {
    connect: { value: async (...args: Parameters<typeof connect>) => { await callsKnown; return connect(...args); } },
    callMedia: { get: () => callMedia },
  });
}
