/**
 * The bridge: the one page of the app's own on a contact's app origin (`/_ghostly-svc/bridge.html`), framed by the
 * app's page. It takes the MessagePort the app hands it, registers the services worker for this origin, and frames
 * the contact's app (`/`) once the worker is in place. From then on it only passes each request the worker hands it on
 * to the app, with the request's own port, so the answer goes straight back to the worker. Built on its own into
 * `/_ghostly-svc/bridge.js` (apps/web/svcBuild.ts).
 */
import { BRIDGE_CLEAR, BRIDGE_CLEARED, BRIDGE_OPEN_LINK, BRIDGE_PORT, BRIDGE_READY, BRIDGE_REFUSED, BRIDGE_SHOWN, SERVICE_FRAME_ALLOW, isServiceHostname, parseServicesHost, workerScript, type BridgeRefusal } from "./protocol";
import { clearSite, dropSharedCookies } from "./clearSite";
import { VIEWER_GUARD_SCRIPT } from "../../../../packages/core/src/viewerGuard";
import { CLIPBOARD_GUARD_SCRIPT } from "../../../../packages/core/src/clipboardGuard";

declare const __SERVICES_HOST__: string;
/** The app's own origin: the one page that may hand this bridge its port. */
declare const __SERVICES_APP_ORIGIN__: string;

// Read before the app's frame is made: its page, on this origin, can change what this page's globals say.
const apply = Reflect.apply;
const describe = Object.getOwnPropertyDescriptor;
const protoOf = Object.getPrototypeOf;
const documentOf = describe(HTMLIFrameElement.prototype, "contentDocument")?.get;
const windowOf = describe(HTMLIFrameElement.prototype, "contentWindow")?.get;
const typeOf = describe(Document.prototype, "contentType")?.get;
const urlOf = describe(Document.prototype, "URL")?.get;
const stateOf = describe(Document.prototype, "readyState")?.get;
const ownNavigator = navigator;
const activationOf = describe(Navigator.prototype, "userActivation")?.get;
const activeOf = typeof UserActivation === "undefined" ? undefined : describe(UserActivation.prototype, "isActive")?.get;
const clock = Date.now;
const portPost = MessagePort.prototype.postMessage;
const Observer = MutationObserver;
const observe = Observer.prototype.observe;
const disconnect = Observer.prototype.disconnect;
const addedOf = describe(MutationRecord.prototype, "addedNodes")?.get;
const countOf = describe(NodeList.prototype, "length")?.get;
const itemOf = NodeList.prototype.item;
const kindOf = describe(Node.prototype, "nodeType")?.get;
const connectedOf = describe(Node.prototype, "isConnected")?.get;
const removeNode = Element.prototype.remove;
const shadowOf = Element.prototype.attachShadow;

/**
 * How long a tap or a key in the app's page counts as the person's (a browser's activation lasts about 5 s): a link the
 * app opens later is not opened for them.
 */
const INPUT_COUNTS_MS = 5_000;

/** Adds a listener to a window, as `addEventListener` does. */
export type Listen = (type: string, listener: EventListener, options?: boolean | AddEventListenerOptions) => void;

/**
 * Adds listeners to `win`, the window of the app's page `doc`, and adds them back each time that page rewrites itself
 * with `document.open()`, which takes every listener of the document and of its window away: the page's own children
 * are replaced then. A listener still there is not added twice (the browser keeps one once).
 */
export function keptListening(win: Window, doc: Document): Listen {
  const kept: Parameters<Listen>[] = [];
  const again = new Observer(() => {
    // Only while it is the window's page: once the window shows another, these are not that one's.
    if (win.document !== doc) { again.disconnect(); return; }
    for (const [type, listener, options] of kept) win.addEventListener(type, listener, options);
  });
  again.observe(doc, { childList: true });
  return (type, listener, options) => {
    kept.push([type, listener, options]);
    win.addEventListener(type, listener, options);
  };
}

/**
 * Whether the person is using the app's page in `win` now: they pressed or tapped in it in the last few seconds, and
 * that activates this page too, as its parent. Not a tap or a key in Ghostly's page around it (another origin), which
 * activates neither; nor the tap on Open that started the app, whose activation the browser also hands the frames it
 * makes right after, this one and the app's: no input of the app's page came with it. False where the browser cannot
 * say. The app's page can stop its own inputs reaching here, which only makes it open nothing.
 */
export function watchUse(win: Window, listen: Listen = (type, listener, options) => win.addEventListener(type, listener, options)): () => boolean {
  let input = -Infinity;
  const seen = (event: Event) => { if (event.isTrusted) input = clock(); };
  for (const type of ["pointerdown", "keydown", "touchend"]) listen(type, seen, true);
  return () => {
    if (clock() - input > INPUT_COUNTS_MS) return false;
    try {
      const activation = activationOf ? apply(activationOf, ownNavigator, []) as UserActivation | undefined : undefined;
      return !!activation && !!activeOf && apply(activeOf, activation, []) === true;
    } catch {
      return false;
    }
  };
}

/**
 * Whether the page in the app's frame may be shown: one the clipboard guard ran first in (`CLIPBOARD_GUARD_SCRIPT`
 * marks the document it watches and leaves its window's `execCommand` fixed in place), or one that runs no script (an
 * empty frame; a PDF, which the app's page sends with `script-src 'none'`). A page whose policy or browser refused the
 * guard, or one this page cannot read (a `sandbox` policy of its own, or the one every other page the guard cannot go
 * into is sent with), is not.
 */
export function guardedPage(frame: HTMLIFrameElement): boolean {
  try {
    return guardedDocument(documentOf ? apply(documentOf, frame, []) as Document | null : null);
  } catch {
    return false;
  }
}

/** `guardedPage` for the document in the frame (null: one this page cannot read). */
export function guardedDocument(doc: Document | null): boolean {
  try {
    if (!doc || !typeOf || !urlOf) return false;
    if (apply(urlOf, doc, []) === "about:blank" || apply(typeOf, doc, []) !== "text/html") return true;
    return guardRan(doc);
  } catch {
    return false;
  }
}

/** Whether the clipboard guard ran in this document: it marked it and fixed its window's `execCommand` in place. */
export function guardRan(doc: Document): boolean {
  try {
    const mark = describe(doc, "ghostlyClipboardGuard");
    if (!mark || mark.value !== true || mark.configurable || mark.writable) return false;
    for (let proto = protoOf(doc) as object | null; proto; proto = protoOf(proto) as object | null) {
      const found = describe(proto, "execCommand");
      if (found) return !found.configurable && !found.writable && typeof found.value === "function";
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Hands `ask` each link the page in `win` opens in a new window (a click on a `target="_blank"` link the page left
 * alone, `window.open` with no target or `_blank`; one to a name no window or frame has yet, such as `_new`, which a
 * browser opens in a new window too), which the view's sandbox would drop with no word: the app's page opens one to
 * another site in a new tab (`outsideLink` in opener.ts). A name one of the page's frames has stays that frame's. Not
 * a guard: the page can skip it, or ask for any link, and the app's page decides what opens.
 */
export function forwardLinks(win: Window, ask: (url: string) => void, listen: Listen = (type, listener, options) => win.addEventListener(type, listener, options)): void {
  const blank = (target: unknown) => typeof target === "string" && target.toLowerCase() === "_blank";
  // This page or a frame around it, never a new window.
  const here = (target: string) => ["_self", "_parent", "_top"].includes(target.toLowerCase());
  const open = win.open;
  // The browser finds the window a name points to: with no address it loads nothing there, and the sandbox refuses
  // the new window a name nobody has would open (null), which leaves the person's tap in place.
  const named = (target: string) => apply(open, win, ["", target]) !== null;
  const clicked = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0) return;
    const link = event.composedPath().find((node) => ["a", "area"].includes((node as Element).localName)) as HTMLAnchorElement | undefined;
    if (!link?.href) return;
    const target = link.getAttribute("target") ?? win.document.querySelector("base[target]")?.getAttribute("target");
    if (!target || here(target) || (!blank(target) && named(target))) return;
    event.preventDefault();
    ask(link.href);
  };
  listen("click", clicked as EventListener);
  win.open = function (url?: string | URL, target?: string, features?: string) {
    if (target && !blank(target)) {
      const found = apply(open, win, [url, target, features]) as Window | null;
      if (found || here(target)) return found;
    }
    try { ask(new URL(String(url ?? ""), win.document.baseURI).href); } catch { /* not a URL: nothing opens */ }
    return null;
  };
}

/** Whether the frame still shows its first empty page (`about:blank`), or one this page cannot read: not the app. */
export function shownBlank(frame: HTMLIFrameElement): boolean {
  try {
    const doc = documentOf ? apply(documentOf, frame, []) as Document | null : null;
    return !doc || !urlOf || apply(urlOf, doc, []) === "about:blank";
  } catch {
    return true;
  }
}

/**
 * Whether the frame's page of the app is parsed, and one it may show (`guardedPage`): there to be seen, though its
 * pictures and frames may still be on their way. Its `load` waits for them, each up to the "too slow" answer.
 */
export function parsedPage(frame: HTMLIFrameElement): boolean {
  try {
    const doc = documentOf ? apply(documentOf, frame, []) as Document | null : null;
    return !!doc && !!stateOf && !shownBlank(frame) && apply(stateOf, doc, []) !== "loading" && guardedDocument(doc);
  } catch {
    return false;
  }
}

/** How often the bridge looks whether a page of the app is parsed, until it is. */
const PARSED_LOOK_MS = 100;

/** How long the bridge waits for the worker it registered to take over, and how often it looks. */
const WORKER_WAIT_MS = 15_000;
const WORKER_LOOK_MS = 50;

/** Settles once the worker of `registration` is the one registered from `script`; refused if it is not in time. */
export function activeIs(registration: ServiceWorkerRegistration, script: string): Promise<void> {
  const until = clock() + WORKER_WAIT_MS;
  return new Promise((resolve, reject) => {
    const look = () => {
      if (registration.active?.scriptURL === script) resolve();
      else if (clock() > until) reject(new Error("The services worker did not take over"));
      else setTimeout(look, WORKER_LOOK_MS);
    };
    look();
  });
}

function say(text: string): void {
  document.body.textContent = text;
}

/** Shows no app, and tells the app's page why: it says so in the profile's words (`BRIDGE_REFUSED`). */
function refuse(reason: BridgeRefusal, text: string): void {
  say(text);
  window.parent.postMessage({ type: BRIDGE_REFUSED, reason }, __SERVICES_APP_ORIGIN__);
}

/** One of this page's guards did not run: what the person sees, and why for whoever runs the server. */
function refused(guard: string): void {
  console.error(`Ghostly: this page's Content-Security-Policy refused ${guard}; its script-src must carry the hashes of this build (nginx-services.conf).`);
  say("This app cannot be opened here: this server's policy is out of date.");
}

/** This page's own copy of the clipboard guard, inline (its policy allows it by its hash, `bridgeHtml`). */
function guardHere(script: string): void {
  const guard = document.createElement("script");
  guard.textContent = script;
  document.head.append(guard);
}

/** Whether `node` is in this page now, as the browser says (the app's page can give an element a word of its own). */
function connected(node: Node | null): boolean {
  try {
    return !!node && !!connectedOf && apply(connectedOf, node, []) === true;
  } catch {
    return false;
  }
}

/**
 * Hands `take` each node a change put in the page, last first, read by a browser's getters (a test DOM's record holds a
 * plain list). Straight from the change's own list: an array of this window's would store and read its items through
 * `Array.prototype`, which the app's page can give an index of its own.
 */
function eachAdded(record: MutationRecord, take: (node: Node) => void): void {
  if (!addedOf || !countOf) {
    for (let i = record.addedNodes.length; i-- > 0;) take(record.addedNodes[i]);
    return;
  }
  const added = apply(addedOf, record, []) as NodeList;
  for (let i = apply(countOf, added, []) as number; i-- > 0;) take(apply(itemOf, added, [i]) as Node);
}

/**
 * Keeps this document to this page's own and the app's frame (`app`), from just before that frame is made. The app's
 * page reaches this document (same origin): a frame it put here would be one of this origin, which it reads by its
 * index (`window[1]`) from the moment a page commits there, before the guard's first script in it runs, and so would
 * a script of its own run in this window. So this page runs no script of this origin's from here on (a policy no
 * element's removal lifts), its body gets a closed shadow root of its own first (it shows the body's children as they
 * are), so the app's page can hide none of its own there, and each element put in the document but the app's frame is
 * taken out as the change is delivered, at the end of the task that put it there: a frame before any page of the
 * contact's loads in it, with whatever it holds. Once the app's frame is gone, nothing is handed on any more (`start`).
 */
function keepToTheApp(app: () => HTMLIFrameElement | null): void {
  try { apply(shadowOf, document.body, [{ mode: "closed" }]).append(document.createElement("slot")); } catch { /* one of this page's own is there already */ }
  const policy = document.createElement("meta");
  policy.setAttribute("http-equiv", "Content-Security-Policy");
  policy.setAttribute("content", "script-src 'none'");
  document.head.append(policy);
  if (!kindOf) return;
  const watching = new Observer((records) => {
    const frame = app();
    if (!connected(frame)) { apply(disconnect, watching, []); return; }
    for (let r = 0; r < records.length; r++) {
      eachAdded(records[r], (node) => {
        if (node !== frame && apply(kindOf, node, []) === 1) apply(removeNode, node, []);
      });
    }
  });
  apply(observe, watching, [document, { childList: true, subtree: true }]);
}

function start(): void {
  const host = parseServicesHost(__SERVICES_HOST__);
  // Only framed, and only on a contact's app origin: anywhere else (the app's own, opened directly) it does nothing.
  if (!host || !isServiceHostname(host, location.hostname) || window.parent === window || !navigator.serviceWorker) {
    say("Nothing to show here.");
    return;
  }
  let app: HTMLIFrameElement | null = null;
  // The pages whose links are handed on already: each one from when it is shown parsed (`look`), before its `load`.
  const linked = new WeakSet<Document>();
  // A page that may be shown has the links it opens in a new window handed to the app's page, once.
  const handLinks = (frame: HTMLIFrameElement) => {
    try {
      const doc = documentOf ? apply(documentOf, frame, []) as Document | null : null;
      const win = windowOf ? apply(windowOf, frame, []) as Window | null : null;
      if (!doc || !win || linked.has(doc)) return;
      linked.add(doc);
      // Only one the person opens in the app (`watchUse`): the app's page checks its own activation too, which a tap
      // on Ghostly's Open, or one in Ghostly's page, gives it for seconds while the app's page loads or runs. Each
      // listener here stays when the page rewrites itself (`keptListening`).
      const listen = keptListening(win, doc);
      const using = watchUse(win, listen);
      forwardLinks(win, (url) => { if (using()) window.parent.postMessage({ type: BRIDGE_OPEN_LINK, url }, __SERVICES_APP_ORIGIN__); }, listen);
      // The app loads another page in its frame: looked at again until that one is parsed.
      listen("pagehide", () => look(frame, doc), { once: true });
    } catch { /* a page that is not HTML: nothing to hand on */ }
  };
  // Looks whether a page of the app other than `left` is parsed, until one is, and hands its links on then: shown, it
  // can be tapped while its pictures and frames are still on their way. The first is said shown then too, not only at
  // its `load`: the app's page says the app is opening until then, over the frame. Only the first: the app's page needs
  // no more.
  const look = (frame: HTMLIFrameElement, left: Document | null) => {
    const parsed = setInterval(() => {
      if (app !== frame) { clearInterval(parsed); return; }
      if (!parsedPage(frame) || (documentOf && apply(documentOf, frame, []) === left)) return;
      clearInterval(parsed);
      handLinks(frame);
      if (!left) window.parent.postMessage({ type: BRIDGE_SHOWN }, __SERVICES_APP_ORIGIN__);
    }, PARSED_LOOK_MS);
  };
  // Each page the app's frame loads is looked at before this page's guard goes over the frame (both listen on the
  // document, as no `load` reaches the window; this one, put there first, runs first): one without the guard of its
  // own is taken away.
  document.addEventListener("load", (event) => {
    if (!app || event.target !== app) return;
    if (guardedPage(app)) {
      handLinks(app);
      // Not the frame's first empty page: the contact's own, or what Ghostly says in its place (too slow, unreachable).
      if (!shownBlank(app)) window.parent.postMessage({ type: BRIDGE_SHOWN }, __SERVICES_APP_ORIGIN__);
      return;
    }
    app = null;
    refuse("unguarded", "This page of the app cannot be shown here.");
  }, true);
  // The app's page reaches this window (same origin): its `execCommand`, and a frame it would put here, are guarded too.
  guardHere(CLIPBOARD_GUARD_SCRIPT);
  // A policy that does not allow it (a server's stale hash for it) refuses it without a word: no app is shown then.
  if (!guardRan(document)) {
    refused("the clipboard guard");
    return;
  }
  let appPort: MessagePort | null = null;
  const workers = navigator.serviceWorker;
  workers.addEventListener("message", (event) => {
    // A request from this origin's worker (no one else can post here), with the port its answer goes back on.
    if (!appPort) return;
    const reply = event.ports[0];
    if (!reply) return;
    // The app's frame is gone (not shown, or its page took this document's nodes with it): a frame put here since is
    // one no look of this page's takes out, and it gets no page of the contact's.
    if (!connected(app)) {
      apply(portPost, reply, [{ type: "error", status: 503, text: "This app is open only while Ghostly shows it." }]);
      return;
    }
    const body = (event.data as { body?: unknown } | null)?.body;
    apply(portPost, appPort, [event.data, body instanceof ArrayBuffer ? [reply, body] : [reply]]);
  });
  workers.startMessages();

  addEventListener("message", (event) => {
    if (appPort || event.source !== window.parent || event.origin !== __SERVICES_APP_ORIGIN__) return;
    const type = (event.data as { type?: unknown } | null)?.type;
    // The chat, its data or its profile went: what the contact's app kept here goes too.
    if (type === BRIDGE_CLEAR) {
      void clearSite(host.suffix).then(() => window.parent.postMessage({ type: BRIDGE_CLEARED }, __SERVICES_APP_ORIGIN__));
      return;
    }
    if (type !== BRIDGE_PORT || !event.ports[0]) return;
    appPort = event.ports[0];
    // The view's label in the profile's language ("Demo, shared by Ana"), never this page's English "Ghostly": the
    // app in it is the contact's, not Ghostly, as the view's bar says.
    const title = (event.data as { title?: unknown }).title;
    // Hide my IP from contacts: the app's frame is on this origin and reaches this window, so the WebRTC guard runs here
    // too, before the frame is made. Inline, as this page's policy allows it by its hash (`bridgeHtml`).
    const relayOnly = (event.data as { relayOnly?: unknown }).relayOnly === true;
    if (relayOnly) {
      guardHere(VIEWER_GUARD_SCRIPT);
      if ("RTCPeerConnection" in window || "webkitRTCPeerConnection" in window) {
        refused("the WebRTC guard");
        return;
      }
    }
    const script = new URL(workerScript(relayOnly), location.href).href;
    // One left by another contact's app (any chat, any profile) is not this one's to read: not framed while it stays.
    void dropSharedCookies(host.suffix)
      .then(() => workers.register(script, { scope: "/", updateViaCache: "none" }))
      // Framed only once this worker answers: the one before it (another build's, or Hide my IP the other way) still
      // would until then, and it is what guards the app's pages.
      .then((registration) => activeIs(registration, script))
      .then(() => {
        // The worker is registered and the guards ran: this page needs no more scripts, and the app's may run none here.
        keepToTheApp(() => app);
        const frame = document.createElement("iframe");
        if (typeof title === "string") frame.title = title;
        frame.setAttribute("allow", SERVICE_FRAME_ALLOW);
        // This page sends no referrer (its server says so); the worker forwards a navigation only with this origin's.
        frame.setAttribute("referrerpolicy", "same-origin");
        frame.src = "/";
        app = frame;
        document.body.replaceChildren(frame);
        look(frame, null);
      }, () => refuse("blocked", "This browser cannot open the app here."));
  });
  window.parent.postMessage({ type: BRIDGE_READY }, __SERVICES_APP_ORIGIN__);
}

start();
