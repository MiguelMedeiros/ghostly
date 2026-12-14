import { afterEach, describe, expect, it, vi } from "vitest";
import { BRIDGE_PORT, BRIDGE_READY, BRIDGE_OPEN_LINK, BRIDGE_REFUSED, BRIDGE_SHOWN } from "../../../../web/src/svc/protocol";
import { runBridgeGuard } from "../pwaBridgeGuard";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLIPBOARD_GUARD_HASH, CLIPBOARD_GUARD_SCRIPT, VIEWER_GUARD_HASH, VIEWER_GUARD_SCRIPT } from "@ghostly/core";

// covers: services.web-open
describe("the bridge whose policy refused its guard", () => {
  /**
   * The bridge (apps/web/src/svc/bridge.ts) when its server's policy refuses one of its inline guards (a hash that is not
   * this build's): it shows no app then. happy-dom runs no script, as such a policy would have the browser do.
   */
  const APP_ORIGIN = "https://app.ghostly.example";
  const LABEL = "ybndrfg8ejkmcpqxot1uwisza345h769";

  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); document.body.replaceChildren(); document.head.replaceChildren(); });

  async function openBridge(): Promise<{ postMessage: ReturnType<typeof vi.fn> }> {
    const dom = (window as unknown as { happyDOM?: { setURL(url: string): void; settings: { disableIframePageLoading: boolean; handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM!;
    Object.assign(dom.settings, { disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true });
    dom.setURL(`https://${LABEL}.svc.ghostly.example/_ghostly-svc/bridge.html`);
    const parent = { postMessage: vi.fn() };
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    const workers = Object.assign(new EventTarget(), { startMessages: () => {}, register: async (script: string) => ({ active: { scriptURL: script } }) });
    Object.defineProperty(navigator, "serviceWorker", { value: workers, configurable: true });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    vi.spyOn(console, "error").mockImplementation(() => {});
    await import("../../../../web/src/svc/bridge");
    return parent;
  }

  function handPort(parent: { postMessage: unknown }, relayOnly: boolean): void {
    const { port1 } = new MessageChannel();
    window.dispatchEvent(new MessageEvent("message", { data: { type: BRIDGE_PORT, relayOnly }, origin: APP_ORIGIN, source: parent as unknown as Window, ports: [port1] }));
  }

  // First in the file: what the guard leaves stays fixed once it ran (runBridgeGuard).
  it("asks for no port and frames no app when the clipboard guard did not run", async () => {
    const parent = await openBridge();
    expect(parent.postMessage).not.toHaveBeenCalledWith({ type: BRIDGE_READY }, APP_ORIGIN);
    handPort(parent, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("cannot be opened here");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("the clipboard guard"));
  });

  it("frames no app with Hide my IP from contacts on when the WebRTC guard did not run", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    runBridgeGuard();
    const parent = await openBridge();
    expect(parent.postMessage).toHaveBeenCalledWith({ type: BRIDGE_READY }, APP_ORIGIN);
    handPort(parent, true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.body.textContent).toContain("cannot be opened here");
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("the WebRTC guard"));
  });

  it("frames the app when both ran (Hide my IP off: no WebRTC guard is asked for)", async () => {
    vi.stubGlobal("RTCPeerConnection", class {});
    runBridgeGuard();
    const parent = await openBridge();
    handPort(parent, false);
    await vi.waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
  });
});

// covers: services.web-open
// covers: settings.network.relay-only
describe("the bridge's frame of the contact's app", () => {
  /**
   * The bridge (apps/web/src/svc/bridge.ts) on a contact's app origin: the frame it puts the contact's app in, once the
   * app's page handed it its port. The worker under it is e2e/web/services-web-open.spec.ts.
   */
  const APP_ORIGIN = "https://app.ghostly.example";
  const LABEL = "ybndrfg8ejkmcpqxot1uwisza345h769";

  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); document.body.replaceChildren(); });

  async function bridgeFrame(relayOnly?: boolean, title?: unknown): Promise<HTMLIFrameElement> {
    const dom = (window as unknown as { happyDOM?: { setURL(url: string): void; settings: { disableIframePageLoading: boolean; handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM!;
    Object.assign(dom.settings, { disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true });
    dom.setURL(`https://${LABEL}.svc.ghostly.example/_ghostly-svc/bridge.html`);
    const parent = { postMessage: vi.fn() };
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    const workers = Object.assign(new EventTarget(), { startMessages: () => {}, register: async (script: string) => ({ active: { scriptURL: script } }) });
    Object.defineProperty(navigator, "serviceWorker", { value: workers, configurable: true });
    // The server's clear of the services host's cookies, before the app is framed.
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    runBridgeGuard();
    await import("../../../../web/src/svc/bridge");
    expect(parent.postMessage).toHaveBeenCalled();
    const { port1 } = new MessageChannel();
    window.dispatchEvent(new MessageEvent("message", { data: { type: BRIDGE_PORT, ...(relayOnly === undefined ? {} : { relayOnly }), ...(title === undefined ? {} : { title }) }, origin: APP_ORIGIN, source: parent as unknown as Window, ports: [port1] }));
    await vi.waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
    return document.querySelector("iframe")!;
  }

  it("cannot take the screen from the view's bar: no full screen", async () => {
    const frame = await bridgeFrame();
    expect(frame.getAttribute("allow")).toBe("");
  });

  it("is named by the view's label in the profile's language, never \"Ghostly\": the bar says the app is not Ghostly", async () => {
    document.title = "Ghostly";
    expect((await bridgeFrame(false, "Démo, partagée par Ana")).title).toBe("Démo, partagée par Ana");
    for (const title of [undefined, 42, ""]) {
      document.body.replaceChildren();
      vi.resetModules();
      expect((await bridgeFrame(false, title)).title, String(title)).toBe("");
    }
  });

  it("runs the WebRTC guard first while Hide my IP from contacts is on: the app's frame, on this origin, reaches this window", async () => {
    // covers: settings.network.relay-only
    const guards = () => [...document.head.querySelectorAll("script")].filter((script) => script.textContent === VIEWER_GUARD_SCRIPT);
    for (const relayOnly of [false, undefined, true]) {
      // The bridge before keeps its page to its own frame for as long as that frame is there.
      document.body.replaceChildren();
      document.head.replaceChildren();
      vi.resetModules();
      await bridgeFrame(relayOnly);
      expect(guards(), String(relayOnly)).toHaveLength(relayOnly ? 1 : 0);
    }
    // Inline: the bridge's policy allows it by its hash, in the page and from the server.
    const web = (file: string) => readFileSync(join(import.meta.dirname, "../../../../web", file), "utf8");
    expect(web("svcBuild.ts")).toContain("script-src 'self' ${CLIPBOARD_GUARD_HASH} ${VIEWER_GUARD_HASH};");
    expect(web("nginx-services.conf")).toContain(`script-src 'self' ${CLIPBOARD_GUARD_HASH} ${VIEWER_GUARD_HASH};`);
  });

  it("registers the worker that guards the app's pages as Hide my IP from contacts is, and frames the app only once that worker answers", async () => {
    // covers: settings.network.relay-only
    for (const relayOnly of [false, true]) {
      document.head.replaceChildren();
      vi.resetModules();
      const dom = (window as unknown as { happyDOM?: { setURL(url: string): void; settings: { disableIframePageLoading: boolean } } }).happyDOM!;
      dom.settings.disableIframePageLoading = true;
      dom.setURL(`https://${LABEL}.svc.ghostly.example/_ghostly-svc/bridge.html`);
      const parent = { postMessage: vi.fn() };
      vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
      vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
      vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
      // The worker registered before (another build's, or Hide my IP the other way) still answers at first.
      const registration = { active: { scriptURL: `https://${LABEL}.svc.ghostly.example/ghostly-services-sw.js` } };
      const register = vi.fn(async () => registration);
      Object.defineProperty(navigator, "serviceWorker", { value: Object.assign(new EventTarget(), { startMessages: () => {}, register }), configurable: true });
      vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
      runBridgeGuard();
      await import("../../../../web/src/svc/bridge");
      window.dispatchEvent(new MessageEvent("message", { data: { type: BRIDGE_PORT, relayOnly }, origin: APP_ORIGIN, source: parent as unknown as Window, ports: [new MessageChannel().port1] }));
      const script = `https://${LABEL}.svc.ghostly.example/ghostly-services-sw.js?relay-only=${relayOnly ? 1 : 0}`;
      await vi.waitFor(() => expect(register).toHaveBeenCalledWith(script, { scope: "/", updateViaCache: "none" }));
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(document.querySelector("iframe"), String(relayOnly)).toBeNull();
      registration.active = { scriptURL: script };
      await vi.waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
      document.body.replaceChildren();
    }
  });

  it("runs the clipboard guard always, before the app's frame is made: the app's page reaches this window's execCommand", async () => {
    for (const relayOnly of [false, true]) {
      document.body.replaceChildren();
      document.head.replaceChildren();
      vi.resetModules();
      await bridgeFrame(relayOnly);
      const scripts = [...document.head.querySelectorAll("script")].map((script) => script.textContent);
      expect(scripts[0], String(relayOnly)).toBe(CLIPBOARD_GUARD_SCRIPT);
    }
  });

  it("tells the app's page when the browser refuses it the services worker, so it says why in the profile's words", async () => {
    // Firefox blocking third-party cookies: the services host is a site of its own, its worker a third party's.
    const dom = (window as unknown as { happyDOM?: { setURL(url: string): void; settings: { disableIframePageLoading: boolean } } }).happyDOM!;
    dom.settings.disableIframePageLoading = true;
    dom.setURL(`https://${LABEL}.svc.ghostly.example/_ghostly-svc/bridge.html`);
    const parent = { postMessage: vi.fn() };
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    const refusal = Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
    const workers = Object.assign(new EventTarget(), { startMessages: () => {}, register: async () => { throw refusal; }, ready: Promise.resolve({}) });
    Object.defineProperty(navigator, "serviceWorker", { value: workers, configurable: true });
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    await import("../../../../web/src/svc/bridge");
    window.dispatchEvent(new MessageEvent("message", { data: { type: BRIDGE_PORT }, origin: APP_ORIGIN, source: parent as unknown as Window, ports: [new MessageChannel().port1] }));
    await vi.waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: BRIDGE_REFUSED, reason: "blocked" }, APP_ORIGIN));
    expect(document.querySelector("iframe")).toBeNull();
  });

  it("does not show a page it cannot read, nor take a frame's word for which page is in it", async () => {
    // Which pages it shows, the guard's and those without scripts, is e2e/web/services-web-clipboard.spec.ts's: the
    // getters it reads are a browser's `Document.prototype`'s.
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    const { guardedDocument, guardedPage } = await import("../../../../web/src/svc/bridge");
    // Cross-origin or opaque (a `sandbox` policy of the page's own): nothing to read, not shown.
    expect(guardedDocument(null)).toBe(false);
    // A `contentDocument` the app's page put on the frame is not what is read: the getter was taken before.
    const frame = document.createElement("iframe");
    Object.defineProperty(frame, "contentDocument", { get: () => ({ URL: "about:blank" }) });
    expect(guardedPage(frame)).toBe(false);
  });

  it("says the app's page is shown once it is parsed, not only at its load, which waits for every picture in it", async () => {
    // The app's page in the frame, as the bridge reads it (a browser's `Document.prototype` getters, which happy-dom
    // has not): one that runs no script, parsed, its picture still on its way, so no `load` yet.
    let state = "loading";
    const page = document.implementation.createHTMLDocument();
    const own = ["URL", "contentType", "readyState"].map((name) => [name, Object.getOwnPropertyDescriptor(Document.prototype, name)] as const);
    for (const [name, value] of [["URL", () => `https://${LABEL}.svc.ghostly.example/`], ["contentType", () => "text/plain"], ["readyState", () => state]] as const) {
      Object.defineProperty(Document.prototype, name, { get: value, configurable: true });
    }
    const framed = vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(page);
    try {
      await bridgeFrame();
      const parent = window.parent as unknown as { postMessage: ReturnType<typeof vi.fn> };
      const shown = () => parent.postMessage.mock.calls.filter(([data]) => (data as { type?: unknown }).type === BRIDGE_SHOWN).length;
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(shown()).toBe(0);
      state = "interactive";
      await vi.waitFor(() => expect(shown()).toBe(1));
      // Said once: the app's page needs only the first.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(shown()).toBe(1);
    } finally {
      framed.mockRestore();
      for (const [name, descriptor] of own) {
        if (descriptor) Object.defineProperty(Document.prototype, name, descriptor);
        else delete (Document.prototype as unknown as Record<string, unknown>)[name];
      }
    }
  });

  it("hands on the links of the app's page from when it is shown parsed, before its load: the person can tap it then", async () => {
    let active = false;
    class FakeActivation { get isActive() { return active; } }
    vi.stubGlobal("UserActivation", FakeActivation);
    const activation = new FakeActivation();
    Object.defineProperty(Navigator.prototype, "userActivation", { get: () => activation, configurable: true });
    // The app's page parsed, its picture still on its way: shown, no `load` yet.
    const page = document.implementation.createHTMLDocument();
    const own = ["URL", "contentType", "readyState"].map((name) => [name, Object.getOwnPropertyDescriptor(Document.prototype, name)] as const);
    for (const [name, value] of [["URL", () => `https://${LABEL}.svc.ghostly.example/`], ["contentType", () => "text/plain"], ["readyState", () => "interactive"]] as const) {
      Object.defineProperty(Document.prototype, name, { get: value, configurable: true });
    }
    const opened: unknown[] = [];
    const win = Object.assign(new EventTarget(), { open: (url: unknown) => { opened.push(url); return null; }, document: page }) as unknown as Window;
    const framed = [vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(win), vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(page)];
    try {
      const frame = await bridgeFrame();
      const parent = window.parent as unknown as { postMessage: ReturnType<typeof vi.fn> };
      const sent = (type: string) => parent.postMessage.mock.calls.filter(([data]) => (data as { type?: unknown }).type === type).map(([data]) => data as { url?: string });
      await vi.waitFor(() => expect(sent(BRIDGE_SHOWN)).toHaveLength(1));
      // A tap in the shown page, on a link to another site.
      win.dispatchEvent(Object.defineProperty(new Event("pointerdown"), "isTrusted", { value: true }));
      active = true;
      win.open("https://docs.example/early", "help");
      expect(sent(BRIDGE_OPEN_LINK).map((data) => data.url)).toEqual(["https://docs.example/early"]);
      // Its `load` later hands them on no second time.
      frame.dispatchEvent(new Event("load"));
      win.dispatchEvent(Object.defineProperty(new Event("pointerdown"), "isTrusted", { value: true }));
      win.open("https://docs.example/later", "help");
      // (A name no window has: looked up, then handed on, by one wrapper only.)
      expect(sent(BRIDGE_OPEN_LINK).map((data) => data.url)).toEqual(["https://docs.example/early", "https://docs.example/later"]);
      expect(opened).toEqual(["https://docs.example/early", "https://docs.example/later"]);
    } finally {
      for (const spy of framed) spy.mockRestore();
      for (const [name, descriptor] of own) {
        if (descriptor) Object.defineProperty(Document.prototype, name, descriptor);
        else delete (Document.prototype as unknown as Record<string, unknown>)[name];
      }
      delete (Navigator.prototype as { userActivation?: unknown }).userActivation;
    }
  });

  it("hands on the links of each later page of the app from when it is shown too, not only from its load", async () => {
    let state = "interactive";
    const own = ["URL", "contentType", "readyState"].map((name) => [name, Object.getOwnPropertyDescriptor(Document.prototype, name)] as const);
    for (const [name, value] of [["URL", () => `https://${LABEL}.svc.ghostly.example/`], ["contentType", () => "text/plain"], ["readyState", () => state]] as const) {
      Object.defineProperty(Document.prototype, name, { get: value, configurable: true });
    }
    // The person taps in the app's page: its activation is this page's too.
    class FakeActivation { get isActive() { return true; } }
    vi.stubGlobal("UserActivation", FakeActivation);
    const activation = new FakeActivation();
    Object.defineProperty(Navigator.prototype, "userActivation", { get: () => activation, configurable: true });
    // A page of the app parsed in the frame, its picture still on its way: no `load` yet.
    const pageIn = () => {
      const page = document.implementation.createHTMLDocument();
      return { page, win: Object.assign(new EventTarget(), { open: () => null, document: page }) as unknown as Window };
    };
    const first = pageIn();
    const windowSpy = vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(first.win);
    const documentSpy = vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(first.page);
    const tap = (win: Window) => win.dispatchEvent(Object.defineProperty(new Event("pointerdown"), "isTrusted", { value: true }));
    try {
      await bridgeFrame();
      const parent = window.parent as unknown as { postMessage: ReturnType<typeof vi.fn> };
      const handed = () => parent.postMessage.mock.calls.filter(([data]) => (data as { type?: unknown }).type === BRIDGE_OPEN_LINK).map(([data]) => (data as { url: string }).url);
      await vi.waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: BRIDGE_SHOWN }, APP_ORIGIN));
      tap(first.win);
      first.win.open("https://docs.example/first");
      expect(handed()).toEqual(["https://docs.example/first"]);
      // The app loads its next page in its frame: it is shown as it parses, its picture on its way too.
      first.win.dispatchEvent(new Event("pagehide"));
      state = "loading";
      const next = pageIn();
      windowSpy.mockReturnValue(next.win);
      documentSpy.mockReturnValue(next.page);
      await new Promise((resolve) => setTimeout(resolve, 300));
      state = "interactive";
      await vi.waitFor(() => {
        tap(next.win);
        next.win.open("https://docs.example/next");
        expect(handed()).toEqual(["https://docs.example/first", "https://docs.example/next"]);
      });
      // Its `load`, once its picture came, changes nothing.
      document.querySelector("iframe")!.dispatchEvent(new Event("load"));
      next.win.open("https://docs.example/again");
      expect(handed()).toEqual(["https://docs.example/first", "https://docs.example/next", "https://docs.example/again"]);
    } finally {
      windowSpy.mockRestore();
      documentSpy.mockRestore();
      for (const [name, descriptor] of own) {
        if (descriptor) Object.defineProperty(Document.prototype, name, descriptor);
        else delete (Document.prototype as unknown as Record<string, unknown>)[name];
      }
      delete (Navigator.prototype as { userActivation?: unknown }).userActivation;
    }
  });

  it("hands on the links of the app's page after it rewrites itself with document.open(), which takes its listeners away", async () => {
    class FakeActivation { get isActive() { return true; } }
    vi.stubGlobal("UserActivation", FakeActivation);
    const activation = new FakeActivation();
    Object.defineProperty(Navigator.prototype, "userActivation", { get: () => activation, configurable: true });
    const page = document.implementation.createHTMLDocument();
    const own = ["URL", "contentType", "readyState"].map((name) => [name, Object.getOwnPropertyDescriptor(Document.prototype, name)] as const);
    for (const [name, value] of [["URL", () => `https://${LABEL}.svc.ghostly.example/`], ["contentType", () => "text/plain"], ["readyState", () => "interactive"]] as const) {
      Object.defineProperty(Document.prototype, name, { get: value, configurable: true });
    }
    // The page's window, whose listeners `document.open()` takes away as a browser does (HTML's document open steps;
    // happy-dom takes only the document's).
    const target = new EventTarget();
    const listening: Parameters<EventTarget["addEventListener"]>[] = [];
    const win = Object.assign(target, { open: () => null, document: page }) as unknown as Window;
    const add = EventTarget.prototype.addEventListener;
    win.addEventListener = ((...args: Parameters<EventTarget["addEventListener"]>) => { listening.push(args); add.apply(target, args); }) as Window["addEventListener"];
    const rewrite = page.open as (this: Document) => Document;
    page.open = function (this: Document) {
      for (const [type, listener, options] of listening.splice(0)) target.removeEventListener(type, listener, options);
      return rewrite.call(this);
    } as unknown as Document["open"];
    const framed = [vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(win), vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(page)];
    // A click on a link to another site in a new window, in the page as the browser hands it to the window.
    const click = () => {
      const link = page.createElement("a");
      link.setAttribute("href", "https://docs.example/guide");
      link.setAttribute("target", "_blank");
      page.body.append(link);
      const event = new MouseEvent("click", { button: 0, cancelable: true });
      Object.defineProperty(event, "composedPath", { value: () => [link, page.body, page.documentElement, page, win] });
      win.dispatchEvent(event);
    };
    const tap = () => win.dispatchEvent(Object.defineProperty(new Event("pointerdown"), "isTrusted", { value: true }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await bridgeFrame();
      const parent = window.parent as unknown as { postMessage: ReturnType<typeof vi.fn> };
      const handed = () => parent.postMessage.mock.calls.filter(([data]) => (data as { type?: unknown }).type === BRIDGE_OPEN_LINK).length;
      await vi.waitFor(() => expect(parent.postMessage).toHaveBeenCalledWith({ type: BRIDGE_SHOWN }, APP_ORIGIN));
      const each = listening.length;
      tap();
      click();
      expect(handed()).toBe(1);
      // The page writes itself anew, twice: the bridge's listeners are back, once each.
      for (let i = 0; i < 2; i++) {
        page.open();
        page.write("<p>written</p>");
        page.close();
        await vi.waitFor(() => expect(listening).toHaveLength(each));
      }
      click();
      expect(handed()).toBe(2);
      // A tap after the seconds the one before counts: seen again too.
      vi.setSystemTime(Date.now() + 6_000);
      tap();
      click();
      expect(handed()).toBe(3);
    } finally {
      vi.useRealTimers();
      for (const spy of framed) spy.mockRestore();
      for (const [name, descriptor] of own) {
        if (descriptor) Object.defineProperty(Document.prototype, name, descriptor);
        else delete (Document.prototype as unknown as Record<string, unknown>)[name];
      }
      delete (Navigator.prototype as { userActivation?: unknown }).userActivation;
    }
  });

  it("hands the app's page each link the app opens in a new window, which the view's sandbox would drop with no word", async () => {
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    const { forwardLinks } = await import("../../../../web/src/svc/bridge");
    const realOpen = window.open;
    const asked: string[] = [];
    try {
      forwardLinks(window, (url) => asked.push(url));
      const link = (attributes: Record<string, string>) => {
        const a = document.createElement("a");
        for (const [name, value] of Object.entries(attributes)) a.setAttribute(name, value);
        a.textContent = "link";
        document.body.append(a);
        return a;
      };
      link({ href: "https://docs.example/a", target: "_blank" }).click();
      link({ href: "https://docs.example/b", target: "_BLANK" }).click();
      // Its own page's links, and one the app took itself, stay the app's.
      link({ href: "#next" }).click();
      const taken = link({ href: "https://docs.example/taken", target: "_blank" });
      taken.addEventListener("click", (event) => event.preventDefault());
      taken.click();
      expect(window.open("https://docs.example/c")).toBeNull();
      window.open("/relative", "_blank");
      expect(asked).toEqual(["https://docs.example/a", "https://docs.example/b", "https://docs.example/c", new URL("/relative", document.baseURI).href]);
    } finally {
      window.open = realOpen;
    }
  });

  it("hands the app's page a link to a name no window has yet (target=\"_new\"), which a browser opens in a new window too", async () => {
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    const { forwardLinks } = await import("../../../../web/src/svc/bridge");
    const realOpen = window.open;
    // As the view's sandbox: a name one of the page's frames has finds that frame, any other new window is refused.
    const opened: unknown[][] = [];
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return String(args[1]).toLowerCase() === "results" ? window : null;
    }) as typeof window.open;
    const asked: string[] = [];
    try {
      forwardLinks(window, (url) => asked.push(url));
      const link = (attributes: Record<string, string>) => {
        const a = document.createElement("a");
        for (const [name, value] of Object.entries(attributes)) a.setAttribute(name, value);
        a.textContent = "link";
        document.body.append(a);
        return a;
      };
      link({ href: "https://docs.example/new", target: "_new" }).click();
      link({ href: "https://docs.example/help", target: "help" }).click();
      // The page's own frame, and the page itself, keep theirs.
      link({ href: "/search?q=1", target: "results" }).click();
      link({ href: "#top", target: "_TOP" }).click();
      expect(window.open("https://docs.example/popup", "popup", "width=400")).toBeNull();
      expect(window.open("/search?q=2", "results")).toBe(window);
      expect(window.open("/again", "_self")).toBeNull();
      expect(asked).toEqual(["https://docs.example/new", "https://docs.example/help", "https://docs.example/popup"]);
      // Looking a name up loads nothing in the window it finds.
      expect(opened.filter((args) => args[0] === "")).toEqual([["", "_new"], ["", "help"], ["", "results"]]);
    } finally {
      window.open = realOpen;
    }
  });

  it("hands on a link only while the person uses the app: not on the tap on Ghostly's Open, nor one in Ghostly's page", async () => {
    // A tap or a key in the app's frame activates this page too, its parent; one in the app's page around it (another
    // origin) does not. The tap on Open does: the browser hands its activation to the frames it makes right after.
    let active = false;
    class FakeActivation { get isActive() { return active; } }
    vi.stubGlobal("UserActivation", FakeActivation);
    const activation = new FakeActivation();
    Object.defineProperty(Navigator.prototype, "userActivation", { get: () => activation, configurable: true });
    // The app's page in the frame, as the bridge reads it once it loaded (by a browser's `Document.prototype` getters,
    // which happy-dom has not): an empty one, which it may show.
    const page = document.implementation.createHTMLDocument();
    for (const [name, value] of [["URL", "about:blank"], ["contentType", "text/html"]]) Object.defineProperty(Document.prototype, name, { get: () => value, configurable: true });
    const win = Object.assign(new EventTarget(), { open: () => null, document: page }) as unknown as Window;
    const framed = [vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue(win), vi.spyOn(HTMLIFrameElement.prototype, "contentDocument", "get").mockReturnValue(page)];
    // An input of the person's (the browser's), or one the app's page makes up.
    const input = (type: string, trusted: boolean) => win.dispatchEvent(Object.defineProperty(new Event(type), "isTrusted", { value: trusted }));
    // The bridge reads the clock it had before the app's frame was made.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const frame = await bridgeFrame();
      const parent = window.parent as unknown as { postMessage: ReturnType<typeof vi.fn> };
      frame.dispatchEvent(new Event("load"));
      const handed = () => parent.postMessage.mock.calls.filter(([data]) => (data as { type?: unknown }).type === BRIDGE_OPEN_LINK).map(([data]) => (data as { url: string }).url);
      // The app's page opens one as it loads, or from a timer: the person did nothing in it.
      expect(win.open("https://tracker.example/a")).toBeNull();
      // Activated by the tap on Open, still no input in the app.
      active = true;
      win.open("https://tracker.example/b");
      // Nor does the app's page get one by making up an input, or by saying it is in use.
      input("pointerdown", false);
      win.open("https://tracker.example/c");
      active = false;
      input("pointerdown", true);
      Object.defineProperty(navigator, "userActivation", { value: { isActive: true }, configurable: true });
      win.open("https://tracker.example/d");
      expect(handed()).toEqual([]);
      // A tap in the app.
      active = true;
      win.open("https://docs.example/guide");
      // A key in it, past the seconds a tap counts.
      vi.setSystemTime(Date.now() + 6_000);
      win.open("https://tracker.example/e");
      input("keydown", true);
      win.open("https://docs.example/next");
      expect(handed()).toEqual(["https://docs.example/guide", "https://docs.example/next"]);
    } finally {
      vi.useRealTimers();
      for (const spy of framed) spy.mockRestore();
      delete (Document.prototype as { URL?: unknown }).URL;
      delete (Document.prototype as { contentType?: unknown }).contentType;
      delete (navigator as { userActivation?: unknown }).userActivation;
      delete (Navigator.prototype as { userActivation?: unknown }).userActivation;
    }
  });
});

// covers: services.web-open
describe("the bridge's frame of the contact's app", () => {
  /**
   * The bridge (apps/web/src/svc/bridge.ts) on a contact's app origin: the frame it puts the contact's app in, once the
   * app's page handed it its port. The view's frame around it is servicesOpener.test.ts.
   */
  const APP_ORIGIN = "https://app.ghostly.example";
  const LABEL = "ybndrfg8ejkmcpqxot1uwisza345h769";

  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); document.body.replaceChildren(); });

  let workers: EventTarget;
  /** The app's page's end of the port it handed the bridge. */
  let appSide: MessagePort;

  async function bridgeFrame(): Promise<HTMLIFrameElement> {
    const dom = (window as unknown as { happyDOM?: { setURL(url: string): void; settings: { disableIframePageLoading: boolean; handleDisabledFileLoadingAsSuccess: boolean } } }).happyDOM!;
    Object.assign(dom.settings, { disableIframePageLoading: true, handleDisabledFileLoadingAsSuccess: true });
    dom.setURL(`https://${LABEL}.svc.ghostly.example/_ghostly-svc/bridge.html`);
    const parent = { postMessage: vi.fn() };
    vi.stubGlobal("__SERVICES_HOST__", "https://*.svc.ghostly.example");
    vi.stubGlobal("__SERVICES_APP_ORIGIN__", APP_ORIGIN);
    vi.spyOn(window, "parent", "get").mockReturnValue(parent as unknown as Window);
    workers = Object.assign(new EventTarget(), { startMessages: () => {}, register: async (script: string) => ({ active: { scriptURL: script } }) });
    Object.defineProperty(navigator, "serviceWorker", { value: workers, configurable: true });
    // The server's clear of the services host's cookies, before the app is framed.
    vi.stubGlobal("fetch", async () => new Response(null, { status: 204 }));
    runBridgeGuard();
    await import("../../../../web/src/svc/bridge");
    expect(parent.postMessage).toHaveBeenCalled();
    const { port1, port2 } = new MessageChannel();
    appSide = port2;
    window.dispatchEvent(new MessageEvent("message", { data: { type: BRIDGE_PORT }, origin: APP_ORIGIN, source: parent as unknown as Window, ports: [port1] }));
    await vi.waitFor(() => expect(document.querySelector("iframe")).not.toBeNull());
    return document.querySelector("iframe")!;
  }

  /** A request of a frame on this origin, as the worker hands it to the bridge: what comes back on its own port. */
  function request(): unknown[] {
    const { port1, port2 } = new MessageChannel();
    const replies: unknown[] = [];
    port2.onmessage = (event) => replies.push(event.data);
    workers.dispatchEvent(new MessageEvent("message", { data: { type: "request", method: "GET", path: "/", headers: [], body: null, destination: "iframe", flow: true }, ports: [port1] }));
    return replies;
  }

  it("writes nothing to the clipboard by itself: no `clipboard-write`", async () => {
    const frame = await bridgeFrame();
    expect((frame.getAttribute("allow") ?? "").split(";").map((feature) => feature.trim())).not.toContain("clipboard-write");
  });

  // The app's page reaches this page's document (same origin). A frame it put there would be one of this origin that
  // no guard runs in as a page commits, whose window that page reads by its index and keeps the `execCommand` of.
  it("takes out whatever else is put in its page before a frame put there loads, and leaves the app no shadow root to hide one in", async () => {
    const frame = await bridgeFrame();
    const stray = document.createElement("iframe");
    stray.src = "/inner";
    document.body.append(stray);
    const host = document.createElement("div");
    host.append(document.createElement("iframe"));
    document.head.append(host);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect([stray.isConnected, host.isConnected]).toEqual([false, false]);
    expect(frame.isConnected).toBe(true);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    // The body has a closed one of this page's own: the app's page can attach none of its own there.
    expect(() => document.body.attachShadow({ mode: "open" })).toThrow();
  });

  it("takes out a frame put in its page while the app's page gives this window's arrays an index of its own", async () => {
    const frame = await bridgeFrame();
    const stray = document.createElement("div");
    stray.append(document.createElement("iframe"));
    // An index no array of this window's stores the frame's holder to (any other value is stored as it would be).
    Object.defineProperty(Array.prototype, "0", {
      set(value: unknown) { if (value !== stray) Object.defineProperty(this, "0", { value, writable: true, enumerable: true, configurable: true }); },
      get() { return undefined; },
      configurable: true,
    });
    try {
      document.body.append(stray);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)["0"];
    }
    expect(stray.isConnected).toBe(false);
    expect(frame.isConnected).toBe(true);
  });

  it("runs no script of this origin's once it frames the app, its own guards and worker before that", async () => {
    await bridgeFrame();
    const policies = [...document.head.querySelectorAll("meta[http-equiv='Content-Security-Policy']")];
    expect(policies.map((meta) => meta.getAttribute("content"))).toContain("script-src 'none'");
    const guard = [...document.head.querySelectorAll("script")].find((script) => script.textContent === CLIPBOARD_GUARD_SCRIPT)!;
    expect(guard.compareDocumentPosition(policies[policies.length - 1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("hands nothing on once the app's frame is gone: a frame put in its page since gets no page of the contact's", async () => {
    // The ports the bridge posts on are this runtime's (the test DOM's own `MessagePort` posts on none of them).
    vi.stubGlobal("MessagePort", Object.getPrototypeOf(new MessageChannel().port1).constructor);
    await bridgeFrame();
    const asked: unknown[] = [];
    appSide.onmessage = (event) => asked.push(event.data);
    request();
    await vi.waitFor(() => expect(asked).toHaveLength(1));
    // The app's page took this page's nodes with it (`document.open()` on it, say).
    document.body.replaceChildren();
    const replies = request();
    await vi.waitFor(() => expect(replies).toEqual([{ type: "error", status: 503, text: "This app is open only while Ghostly shows it." }]));
    expect(asked).toHaveLength(1);
  });
});
