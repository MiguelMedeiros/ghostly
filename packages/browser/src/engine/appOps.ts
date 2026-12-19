import { APPS_ENABLED } from '../shared/features';
import { APP_RANGE_LIMITS, chatAppId, isAppRef, isAppVersion, isServeId, publicKeyFromZ32, type AppRangeTask, type AppSendError } from "@ghostly/core";
import { engineError } from "@ghostly/core";
import { GhostlyHttpError, HTTP_SERVICE_PROTO, LEGACY_SERVICES, MAX_SHARED_APPS, formatLocalTarget, parseLocalTarget, serviceIdFromName, type ClientRequest, type ClientResponse, type HostedHttpService, type ServiceAd } from "@ghostly/core";
import { lazyApps, type LazyApps } from "./lazyApps";
import type { AppDataExport, AppDataExportText, AppFileAt, AppCheckResult, AppPreview, AppRunEntry, AppRunStatus, AppSource, AppStorePreview, AppStoreSummary, BuiltInAppOffer, InstalledAppView } from "./apps";
import type { StoredLink, StoredService } from "../shared/types";
import { mayReach } from "./serviceAccess";
import { type LiveLink, participationKeyOf, REQUEST_COUNTS_MS } from "./nodeTypes";
import type { GhostlyNode } from "./node";


export class AppOps {
  readonly node: GhostlyNode;

  constructor(node: GhostlyNode) {
    this.node = node;
  }

  /** A request only moves a counter: the counts go out with the next state, at most once a `REQUEST_COUNTS_MS`. */
  readonly requestCounts = new Map<string, number>();

  /** One per service and contact that was served: aborted once that contact may no longer reach it (`servicesChanged`). */
  readonly serviceGrants = new Map<string, { serviceId: string; peerPubKeyZ32: string; revoke: AbortController }>();


  // ---------- mini-apps: installed apps, stores and app storage (WISP 1200; `apps.ts`) ----------

  appShelf?: LazyApps;

  /** The installed apps and stores, refused while the apps feature is off. */
  get appStore(): LazyApps {
    if (!this.appsOn || this.appsWireOnly) throw this.appsOff();
    return this.appShelf ??= lazyApps({
      fetcher: this.node.options.appFetch,
      fetchOnline: () => this.node.networkOn,
      // A 1:1 chat from the moment it exists, paired or not: its storage is this profile's, under the chat's id, which
      // pairing does not change (and its contact, once pinned, never does). Nothing reaches a contact before the pairing
      // (`appChat` needs the pinned key). An app opened while the contact was still joining had every storage call refused.
      isChat: (scope) => { const stored = this.node.links.get(scope)?.stored; return !!stored && !stored.group && !!stored.profile; },
      online: () => this.node.networkOn && !this.node.shuttingDown,
      // The update check read every store again; an app's files dropped or fetched back changed no store.
      checked: (_results, stores = false) => this.node.events.onAppsChecked?.({ stores }),
      ...(this.node.options.builtInApp && { readBuiltIn: this.node.options.builtInApp }),
    });
  }

  appList(): Promise<InstalledAppView[]> { return this.appStore.list(); }

  appBuiltIns(): Promise<BuiltInAppOffer[]> { return this.appStore.builtIns(); }

  appStoreList(params?: { held?: string[] }): Promise<AppStoreSummary[]> { return this.appStore.listStores(params); }

  appStorePreview(params: { url: string }): Promise<AppStorePreview> { return this.appStore.previewStore(params); }

  /**
   * A store added, removed or read again: the pages are told, as after an update check, so another tab's Apps page reads
   * its stores again, and its installed apps (a store can list, remove or revoke one; a removed one unpins its apps).
   */
  async appStoreAdd(params: { url: string; key?: string }): Promise<AppStoreSummary> {
    const added = await this.appStore.addStore(params);
    this.node.events.onAppsChecked?.({ stores: true });
    return added;
  }

  async appStoreRemove(params: { key: string }): Promise<void> {
    await this.appStore.removeStore(params);
    this.node.events.onAppsChecked?.({ stores: true });
  }

  async appStoreRefresh(params: { key?: string } = {}): Promise<AppStoreSummary[]> {
    const read = await this.appStore.refreshStores(params);
    this.node.events.onAppsChecked?.({ stores: true });
    return read;
  }

  appPreview(params: AppSource): Promise<AppPreview> { return this.appStore.preview(params); }

  /** Installs an app; the pages are told, so another tab's Apps page, built-in row and cards show it installed. */
  async appInstall(params: { stage?: string; digest: string; grant: string[]; asks?: string[] }): Promise<InstalledAppView> {
    const app = await this.appStore.install(params);
    this.node.events.onAppsChecked?.({ stores: false });
    return app;
  }

  /**
   * Installs a waiting update; the pages are told, so another tab's screen drops its Update. Refused too: a refusal may
   * have dropped the update (its files gone, unlisted, revoked) or changed what it adds, and another tab's Update stayed.
   */
  async appUpdateAccept(params: { ref: string; sequence?: number; added?: string[] }): Promise<InstalledAppView> {
    try {
      return await this.appStore.acceptUpdate(params);
    } finally {
      this.node.events.onAppsChecked?.({ stores: false });
    }
  }

  appCheckUpdates(): Promise<AppCheckResult[]> { return this.appStore.checkUpdates(); }

  /** Uninstalls an app. One running then is closed in every chat (the contact hears `close`), and the pages are told, to stop its frames. */
  async appUninstall(params: { ref: string }): Promise<void> {
    await this.appStore.uninstall(params);
    this.node.appsCloseOf(params.ref);
    this.node.events.onAppsChecked?.({ stores: false });
  }

  appRunCheck(params: { ref: string }): Promise<AppRunStatus> { return this.appStore.runCheck(params); }

  appFetchFiles(params: { ref: string }): Promise<AppRunStatus> { return this.appStore.fetchFiles(params); }

  appEntry(params: { ref: string; runAnyway?: boolean }): Promise<AppRunEntry> { return this.appStore.entry(params); }

  appRunnable(params: { ref: string; digest?: string }): Promise<void> { return this.appStore.runnable(params); }

  appFile(params: { ref: string; path: string; digest?: string }): Promise<Uint8Array> { return this.appStore.file(params); }

  appFileAt(params: { ref: string; path: string; digest?: string }): Promise<AppFileAt | null> { return this.appStore.fileAt(params); }

  appStorageGet(params: { ref: string; scope: string; key: string; digest?: string }): Promise<{ value: import("@ghostly/core").JsonValue } | null> { return this.appStore.storageGet(params); }

  appStorageSet(params: { ref: string; scope: string; key: string; value: unknown; digest?: string }): Promise<void> { return this.appStore.storageSet(params); }

  appStorageDelete(params: { ref: string; scope: string; key: string; digest?: string }): Promise<void> { return this.appStore.storageDelete(params); }

  appStorageKeys(params: { ref: string; scope: string; digest?: string }): Promise<string[]> { return this.appStore.storageKeys(params); }

  appDataExport(params: { ref: string }): Promise<AppDataExport[]> { return this.appStore.exportData(params); }

  appDataExportText(params: { ref: string }): Promise<AppDataExportText[]> { return this.appStore.exportDataText(params); }


  /** Mini-apps are on in this build (`APPS_ENABLED`) or for this engine (`apps`). */
  get appsOn(): boolean { return !!(this.node.options.apps ?? APPS_ENABLED); }

  /** `apps/1` only (`apps: "wire"`): this host runs no mini-app and keeps no store, so nothing is installed here to check. */
  get appsWireOnly(): boolean { return this.node.options.apps === "wire"; }


  /** Why an app call is refused: this client runs no mini-app (`apps: false`, or `"wire"` for the store's), or the build has them off. */
  appsOff(): Error {
    return new Error(this.node.options.apps === false || this.appsWireOnly ? "Apps do not run on this client" : "Apps are unavailable in this release");
  }

  /** Before an app's frames go to a contact: a version removed or revoked here says nothing more (WISP 1200 § Takedowns). */
  async appChatRunnable(ref: string, digest?: string): Promise<void> {
    if (!this.appsWireOnly) await this.appStore.chatRunnable({ ref, digest });
  }


  /** A paired 1:1 chat and the chat app id of `ref` in it, from the two pinned participation keys (WISP 1200 § In a chat). */
  appChat(linkId: string, ref: string): { live: LiveLink; app: string } {
    if (!this.appsOn) throw this.appsOff();
    const live = typeof linkId === "string" ? this.node.links.get(linkId) : undefined;
    if (!live || live.stored.group || !live.stored.profile) throw new Error("No such chat");
    if (!isAppRef(ref)) throw new Error("Not an app reference");
    // This side's key as kept for the chat, not derived from its seed at every frame an app sends.
    const mine = participationKeyOf(live), { pairedPeerKey } = live.stored;
    if (!mine || !pairedPeerKey) throw new Error("This chat is not paired yet");
    return { live, app: chatAppId(publicKeyFromZ32(mine), publicKeyFromZ32(pairedPeerKey), ref) };
  }


  /** `appChat`, for a call that reaches the contact: none does while the contact is blocked here. */
  appChatReaching(linkId: string, ref: string): { live: LiveLink; app: string } {
    const chat = this.appChat(linkId, ref);
    if (this.node.deviceOps.blockedChat(chat.live.stored)) throw new Error("This contact is blocked");
    return chat;
  }


  /** The chat app id of an app in a paired chat: how the contact's frames name it. */
  appId({ linkId, ref }: { linkId: string; ref: string }): { app: string } {
    return { app: this.appChat(linkId, ref).app };
  }


  /** Whether `ref` is open on this side in a paired chat (an open still reading the store is not yet). */
  appIsOpen({ linkId, ref }: { linkId: string; ref: string }): boolean {
    const { live, app } = this.appChat(linkId, ref);
    return live.appsOpen?.has(app) ?? false;
  }


  /**
   * This side opened an app in a paired chat, or updated it: `open` goes to the contact now when the session is live,
   * and again on every session that comes back while it stays open.
   */
  async appOpen({ linkId, ref, version, digest }: { linkId: string; ref: string; version: string; digest?: string }): Promise<{ app: string }> {
    const { live, app } = this.appChatReaching(linkId, ref);
    if (!isAppVersion(version)) throw new Error("Not an app version");
    // A chat stopped on a key change: no app opens with that contact until the person acts (`open` would go once it comes back).
    const stop = this.node.chatOps.chatStopped(live);
    if (stop) throw new Error(stop);
    // A version removed or revoked since it started says nothing more to the contact (WISP 1200 § Takedowns).
    // The calls run side by side: a close (or a later open) that came while this one read the store wins.
    const turn = this.appTurn(linkId, app);
    await this.appChatRunnable(ref, digest);
    if (this.appTurns.get(`${linkId} ${app}`) !== turn) return { app };
    const open = live.appsOpen ??= new Map();
    if (live.link) live.link.openApp(app, version);
    else open.set(app, version);
    return { app };
  }


  /** The last open or close of each app in each chat, by chat and chat app id: an open still reading the store is not the last. */
  readonly appTurns = new Map<string, number>();

  nextAppTurn = 0;

  appTurn(linkId: string, app: string): number {
    const turn = ++this.nextAppTurn;
    this.appTurns.set(`${linkId} ${app}`, turn);
    return turn;
  }


  /** Closes `app` in a chat, and any open of it still on its way. */
  appCloseIn(linkId: string, live: LiveLink, app: string): void {
    this.appTurn(linkId, app);
    if (live.link) live.link.closeApp(app);
    else live.appsOpen?.delete(app);
  }


  /** This side closed an app in a paired chat: `close` goes now when the session is live. */
  appClose({ linkId, ref }: { linkId: string; ref: string }): void {
    const { live, app } = this.appChat(linkId, ref);
    this.appCloseIn(linkId, live, app);
  }


  /** One data frame of an app open on both sides, on the live session only; nothing is kept to send later. */
  async appSend({ linkId, ref, data, digest }: { linkId: string; ref: string; data: unknown; digest?: string }): Promise<{ error: AppSendError | null }> {
    const { live, app } = this.appChatReaching(linkId, ref);
    if (!live.appsOpen?.has(app)) return { error: "not-open" };
    await this.appChatRunnable(ref, digest);
    return { error: live.link ? live.link.sendAppData(app, data) : "offline" };
  }


  /** Ranges the contact's apps asked, by chat, app and this engine's number for the ask, until a page answers them. */
  readonly appRanges = new Map<string, AppRangeTask>();

  /**
   * Asks the session no longer serves (cancelled, the contact's app closed, the session ended) that a page may still be
   * reading: its answer sends nothing, and only gives the place back. At most 4 per chat app, the places they hold.
   */
  readonly appRangesStopped = new Map<string, AppRangeTask>();

  nextAppRangeAsk = 0;


  /**
   * Every task stays until a page answers it, live or not: until the link settles it, it holds one of its app's places
   * (WISP 1200: at most 4 in flight), so the contact gets `busy` rather than more reads while a page is still reading.
   * The page answers under a number of the engine's, not the contact's: a number the contact cancelled is free for it to
   * ask again while the page still reads the first ask, whose answer must not go out as the second's.
   */
  appRangeAsked(linkId: string, task: AppRangeTask): void {
    // The chat's asks its session no longer serves leave this table: an answer to one sends nothing. One that still holds
    // a place waits in `appRangesStopped` for the page's answer to give it back; one that holds none (this side's app
    // closed, the link went) waits for nothing, or a page that never answers it left it here for good.
    const link = this.node.links.get(linkId)?.link;
    for (const [key, held] of this.appRanges) if (key.startsWith(`${linkId} `) && !(held.live && link?.holdsAppRange(held))) {
      this.appRanges.delete(key);
      if (link?.holdsAppRange(held)) this.appRangesStopped.set(key, held);
    }
    for (const [key, held] of this.appRangesStopped) if (key.startsWith(`${linkId} `) && !link?.holdsAppRange(held)) this.appRangesStopped.delete(key);
    const request = ++this.nextAppRangeAsk;
    this.appRanges.set(`${linkId} ${task.app} ${request}`, task);
    const { app, serve, file, offset, length } = task;
    this.node.events.onAppRange?.(linkId, { app, request, serve, file, offset, length });
  }


  /** The app reference and running version behind each chat app id that served a file, by chat: what an answer is checked against. */
  readonly appServing = new Map<string, { ref: string; digest?: string }>();


  /** Lets the contact's app read `file`, one of this side's linked files, while both have the app open on this session. */
  async appServe({ linkId, ref, file, digest }: { linkId: string; ref: string; file: string; digest?: string }): Promise<{ serve: string } | { error: "not-open" | "offline" | "peer-closed" }> {
    const { live, app } = this.appChatReaching(linkId, ref);
    if (typeof file !== "string" || !file) throw new Error("Not a file");
    // A version removed or revoked serves nothing to the contact (WISP 1200 § Takedowns).
    await this.appChatRunnable(ref, digest);
    if (!live.link) return { error: "offline" };
    const served = live.link.serveAppFile(app, file);
    if ("serve" in served) this.appServing.set(`${linkId} ${app}`, { ref, ...(digest !== undefined && { digest }) });
    return served;
  }


  appUnserve({ linkId, serve }: { linkId: string; serve: string }): void {
    if (!this.appsOn) throw this.appsOff();
    this.node.links.get(linkId)?.link?.unserveAppFile(serve);
  }


  /** A page's answer to an `app-range` it served: the bytes and the file's size go to the contact, or why they cannot. */
  async appRangeAnswer({ linkId, app, request, bytes, size, error }: { linkId: string; app: string; request: number; bytes?: Uint8Array; size?: number; error?: "changed" | "gone" }): Promise<void> {
    if (!this.appsOn) throw this.appsOff();
    const key = `${linkId} ${app} ${request}`, task = this.appRanges.get(key) ?? this.appRangesStopped.get(key);
    this.appRanges.delete(key);
    this.appRangesStopped.delete(key);
    if (!task) return;
    // The version that served it, stopped since (WISP 1200 § Takedowns): no byte goes, and every serve of that app ends.
    const serving = this.appServing.get(`${linkId} ${app}`);
    const stopped = serving && await this.appChatRunnable(serving.ref, serving.digest).then(() => false, () => true);
    const live = this.node.links.get(linkId), link = live?.link;
    if (!link) return;
    // A contact blocked while the page read its ask gets none of the file.
    if (this.node.deviceOps.blockedChat(live.stored)) return link.failAppRange(task, "gone");
    if (stopped) {
      link.failAppRange(task, "gone");
      for (const serve of link.appServes(app)) link.unserveAppFile(serve);
      this.appServing.delete(`${linkId} ${app}`);
      return;
    }
    // A task no longer live goes on too: `sendAppRange` sends nothing for it and frees its place.
    if (error === "changed" || error === "gone") return link.failAppRange(task, error);
    if (!(bytes instanceof Uint8Array) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return link.failAppRange(task, "gone");
    void link.sendAppRange(task, bytes, size);
  }


  /** Reads a range of what the contact's app serves in this chat, or why not. */
  async appRemoteRead({ linkId, ref, serve, offset, length, digest }: { linkId: string; ref: string; serve: string; offset: number; length: number; digest?: string }): Promise<{ bytes: Uint8Array; size: number } | { error: string }> {
    const { live, app } = this.appChatReaching(linkId, ref);
    // A version removed or revoked reads nothing of the contact's either.
    await this.appChatRunnable(ref, digest);
    if (!live.link) return { error: "offline" };
    if (!isServeId(serve)) return { error: "not-served" };
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > APP_RANGE_LIMITS.requestBytes || !Number.isSafeInteger(offset + length)) throw new Error("Not a range");
    try { return await live.link.readAppRange(app, serve, offset, length); } catch (error) { return { error: error instanceof Error ? error.message : "failed" }; }
  }


  /** Every page went away: no app runs here any more, so each open one is closed (`close` goes where it can). */
  appsCloseAll(): void {
    for (const [linkId, live] of this.node.links) for (const app of [...live.appsOpen?.keys() ?? []]) this.appCloseIn(linkId, live, app);
    // Opens still reading the store: no page is left to run them.
    for (const key of this.appTurns.keys()) this.appTurns.set(key, ++this.nextAppTurn);
  }


  /**
   * The chat's contact was blocked here: each app open in it closes (its serves end, and a page's answer to an ask sends
   * nothing), an open still reading the store opens nothing, and the contact's apps read as closed to the pages, as its
   * frames no longer reach them. Unblocked: the ones the contact has open on this session read as open again.
   */
  appsBlocked(linkId: string, live: LiveLink, blocked: boolean): void {
    if (!this.appsOn) return;
    if (blocked) {
      for (const app of [...live.appsOpen?.keys() ?? []]) this.appCloseIn(linkId, live, app);
      for (const key of this.appTurns.keys()) if (key.startsWith(`${linkId} `)) this.appTurns.set(key, ++this.nextAppTurn);
      for (const asks of [this.appRanges, this.appRangesStopped]) for (const [key, task] of asks) if (key.startsWith(`${linkId} `)) {
        asks.delete(key);
        live.link?.failAppRange(task, "gone");
      }
      for (const key of this.appServing.keys()) if (key.startsWith(`${linkId} `)) this.appServing.delete(key);
    }
    for (const [app, v] of live.link?.peerApps ?? []) this.node.events.onAppFrame?.(linkId, blocked ? { app, o: "close" } : { app, o: "open", v });
  }


  /** An app that went (uninstalled, or a bot no longer serves it) is closed in every chat it was open in, as `appClose` does. */
  appsCloseOf(ref: string): void {
    for (const [linkId, live] of this.node.links) {
      if (!live.appsOpen?.size) continue;
      const { app } = this.appChat(linkId, ref);
      if (live.appsOpen.has(app)) this.appCloseIn(linkId, live, app);
    }
  }


  /** Used by the viewer: a request to a service some peer shares with us. */
  async request(peerPubKeyZ32: string, serviceId: string, request: ClientRequest): Promise<ClientResponse> {
    const live = [...this.node.links.values()].find((l) => l.stored.peerPubKeyZ32 === peerPubKeyZ32);
    if (!live) throw new GhostlyHttpError("unknown-peer", "You have no link to this peer");
    // A view left open on a contact blocked since asks nothing more of it.
    if (this.node.settings.blockedContacts?.includes(peerPubKeyZ32)) throw new GhostlyHttpError("blocked", "You blocked this contact");
    if (!live.link) throw new GhostlyHttpError("offline", "Ghostly is offline");
    return live.link.request(serviceId, request);
  }


  // -- services ------------------------------------------------------------

  addService({ name, target }: { name: string; target: string }): { serviceId: string } {
    const cleanName = name.trim().slice(0, 48);
    if (!cleanName) throw new Error("Give the service a name");
    const normalized = formatLocalTarget(parseLocalTarget(target));
    const service: StoredService = {
      id: serviceIdFromName(
        cleanName,
        this.node.services.map((s) => s.id),
      ),
      name: cleanName,
      target: normalized,
      enabled: true,
      createdAt: Date.now(),
    };
    this.node.services.push(service);
    void this.node.storage.putService(service);
    this.servicesChanged();
    return { serviceId: service.id };
  }


  removeService({ serviceId }: { serviceId: string }): void {
    this.node.services = this.node.services.filter((s) => s.id !== serviceId);
    // An app added again under the same name gets the same id: it starts with no requests of its own.
    this.requestCounts.delete(serviceId);
    void this.node.storage.deleteService(serviceId);
    this.servicesChanged();
  }


  setServiceShared({ serviceId, peerPubKeyZ32, shared }: { serviceId: string; peerPubKeyZ32: string; shared: boolean }): void {
    const service = this.node.services.find((s) => s.id === serviceId);
    if (!service) return;
    // Counted stopped or running: one turned on again later would push another off the contact's list.
    if (shared && !service.sharedWith?.includes(peerPubKeyZ32)
      && this.node.services.filter((s) => s.sharedWith?.includes(peerPubKeyZ32)).length >= MAX_SHARED_APPS) throw engineError("serviceShareFull", { max: MAX_SHARED_APPS });
    const granted = new Set(service.sharedWith ?? []);
    if (shared) granted.add(peerPubKeyZ32); else granted.delete(peerPubKeyZ32);
    if (granted.size === (service.sharedWith?.length ?? 0) && [...granted].every(k => service.sharedWith?.includes(k))) return;
    service.sharedWith = [...granted];
    void this.node.storage.putService(service);
    this.servicesChanged();
  }


  /**
   * A deleted chat's contact loses the services shared with it, unless another chat with the same key is left. Kept,
   * the grant had no chat to be turned off from, and the same invite joined again (the same key) was served again.
   */
  unshareServicesOf(peerPubKeyZ32: string): void {
    if (!peerPubKeyZ32 || [...this.node.links.values()].some(({ stored }) => !stored.group && stored.peerPubKeyZ32 === peerPubKeyZ32)) return;
    const granted = this.node.services.filter((s) => s.sharedWith?.includes(peerPubKeyZ32));
    for (const service of granted) {
      service.sharedWith = service.sharedWith!.filter((k) => k !== peerPubKeyZ32);
      void this.node.storage.putService(service);
    }
    if (granted.length) this.servicesChanged();
  }


  /**
   * At start, the same rule for contacts whose chats are already gone: a chat deleted on a release that kept its
   * contact's grants left that key shared for good, with no chat to turn it off from. Before any link runs, so no
   * session or answer has it yet.
   */
  unshareServicesOfGone(links: StoredLink[]): void {
    const contacts = new Set(links.filter((l) => !l.group && l.peerPubKeyZ32).map((l) => l.peerPubKeyZ32));
    for (const service of this.node.services) {
      const kept = service.sharedWith?.filter((k) => contacts.has(k));
      if (!kept || kept.length === service.sharedWith!.length) continue;
      service.sharedWith = kept;
      void this.node.storage.putService(service);
    }
  }


  setServiceEnabled({ serviceId, enabled }: { serviceId: string; enabled: boolean }): void {
    const service = this.node.services.find((s) => s.id === serviceId);
    if (!service || service.enabled === enabled) return;
    service.enabled = enabled;
    void this.node.storage.putService(service);
    this.servicesChanged();
  }


  /** What this peer advertises. Chat, voice and video are what Ghostly always offered. */
  /** A contact is only told about the services it was granted. */
  advertisedServices(peerPubKeyZ32: string): ServiceAd[] {
    return [
      ...LEGACY_SERVICES,
      ...this.node.services
        .filter((s) => this.reaches(s, peerPubKeyZ32))
        .map((s): ServiceAd => ({ id: s.id, type: "http", name: s.name, proto: HTTP_SERVICE_PROTO })),
    ];
  }


  /** The only place a service id turns into a URL. Disabled or unknown ids do not resolve. */
  /**
   * The authorization, on the side that serves. Filtering the advertisement is
   * not enough: a contact that saw an id once, or guessed one, would still be
   * served. This is the check that decides.
   */
  hostedService(id: string, peerPubKeyZ32: string): HostedHttpService | undefined {
    const service = this.node.services.find((s) => s.id === id);
    if (!service || !this.reaches(service, peerPubKeyZ32)) return undefined;
    try {
      const target = parseLocalTarget(service.target);
      this.requestCounts.set(id, (this.requestCounts.get(id) ?? 0) + 1);
      // A page loading its assets asks many times a second: one state a second carries the counts, not one per request.
      // The counts are no chat's nor group's (`services`, read fresh in every state): every view stays as it was.
      this.node.scheduleState(REQUEST_COUNTS_MS);
      const key = `${id} ${peerPubKeyZ32}`;
      let grant = this.serviceGrants.get(key);
      if (!grant) this.serviceGrants.set(key, grant = { serviceId: id, peerPubKeyZ32, revoke: new AbortController() });
      return { id, target, revoked: grant.revoke.signal };
    } catch {
      return undefined;
    }
  }


  /** `mayReach`, and the contact is not blocked: its grants are kept for an unblock, but nothing is served or told to it. */
  private reaches(service: StoredService, peerPubKeyZ32: string): boolean {
    return mayReach(service, peerPubKeyZ32) && !this.node.settings.blockedContacts?.includes(peerPubKeyZ32);
  }


  servicesChanged(): void {
    // Stopped, removed or unshared: the answers still on their way to that contact are not sent.
    for (const [key, grant] of this.serviceGrants) {
      const service = this.node.services.find((s) => s.id === grant.serviceId);
      if (service && this.reaches(service, grant.peerPubKeyZ32)) continue;
      this.serviceGrants.delete(key);
      grant.revoke.abort();
    }
    for (const live of this.node.links.values()) void live.link?.refreshServices();
    this.node.metaChanged();
  }

  stop(): void {
    this.appShelf?.stop();
  }
}
