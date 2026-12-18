import { afterEach, describe, expect, it, vi } from "vitest";

// covers: app.pwa.offline

/**
 * The language a person picked before the app's worker controlled the page (apps/web/src/sw/sw.ts): its files were
 * fetched by a page the worker did not see, and the install took the browser's language only. Once the worker
 * controls the page, the page names its language (`keep-language`) and the worker keeps that language's files, so
 * the app opens offline in it.
 */
const ORIGIN = "https://app.ghostly.tools";

const pathOf = (request: string | { url: string }) => {
  const url = typeof request === "string" ? request : request.url;
  return url.startsWith("http") ? new URL(url).pathname : url;
};

class MemoryCache {
  readonly entries = new Map<string, string>();
  constructor(private readonly serve: (path: string) => Promise<string>) {}
  async match(request: string | { url: string }) { return this.entries.get(pathOf(request)); }
  async put(request: string | { url: string }, response: string) { this.entries.set(pathOf(request), response); }
  async add(request: { url: string }) { this.entries.set(pathOf(request), await this.serve(pathOf(request))); }
  async addAll(requests: { url: string }[]) {
    const answers = await Promise.all(requests.map((request) => this.serve(pathOf(request))));
    requests.forEach((request, at) => this.entries.set(pathOf(request), answers[at]!));
  }
  async keys() { return [...this.entries.keys()].map((path) => ({ url: ORIGIN + path })); }
}

class MemoryCacheStorage {
  readonly byName = new Map<string, MemoryCache>();
  constructor(private readonly serve: (path: string) => Promise<string>) {}
  async keys() { return [...this.byName.keys()]; }
  async open(name: string) {
    let cache = this.byName.get(name);
    if (!cache) { cache = new MemoryCache(this.serve); this.byName.set(name, cache); }
    return cache;
  }
  async delete(name: string) { return this.byName.delete(name); }
  async match(request: string | { url: string }, options?: { cacheName?: string }) {
    if (options?.cacheName) return this.byName.get(options.cacheName)?.match(request);
    for (const cache of this.byName.values()) { const found = await cache.match(request); if (found) return found; }
    return undefined;
  }
}

type Listener = (event: Record<string, unknown>) => void;

const LANGUAGES = { ar: ["/assets/ar-A1.js", "/assets/emojiNames_ar-B2.js"], fr: ["/assets/fr-C3.js"] };

describe("a language picked before the worker controlled the page", () => {
  let storage: MemoryCacheStorage;
  let served: string[];
  let online: boolean;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  /** The build's worker, installed and activated in a browser that reads English: its listeners. */
  async function activeWorker(scope = `${ORIGIN}/`): Promise<Map<string, Listener>> {
    served = [];
    online = true;
    storage = new MemoryCacheStorage(async (path) => {
      if (!online) throw new TypeError("Failed to fetch");
      served.push(path);
      return path;
    });
    vi.stubGlobal("caches", storage);
    vi.stubGlobal("navigator", { languages: ["en-US"], language: "en-US" });
    vi.stubGlobal("Request", class { url: string; constructor(url: string) { this.url = url; } });
    vi.stubGlobal("__SW_BUILD__", "B");
    vi.stubGlobal("__SW_PRECACHE__", ["/", "/assets/main-B.js"]);
    vi.stubGlobal("__SW_LANGUAGES__", LANGUAGES);
    vi.stubGlobal("__SW_LAZY__", []);
    const listeners = new Map<string, Listener>();
    vi.stubGlobal("self", {
      location: new URL(`${ORIGIN}/sw.js`),
      registration: { scope, installing: null, waiting: null },
      clients: { claim: async () => {}, matchAll: async () => [] },
      skipWaiting: async () => {},
      addEventListener: (type: string, listener: Listener) => { listeners.set(type, listener); },
    });
    await import("../../../../web/src/sw/sw");
    if (scope === `${ORIGIN}/`) {
      await fire(listeners, "install");
      await fire(listeners, "activate");
    }
    return listeners;
  }

  function fire(listeners: Map<string, Listener>, type: "install" | "activate"): Promise<unknown> {
    const waits: Promise<unknown>[] = [];
    listeners.get(type)!({ waitUntil: (promise: Promise<unknown>) => { waits.push(promise); } });
    return Promise.all(waits);
  }

  /** A page of the app says something to the worker: what the worker waited for. */
  function say(listeners: Map<string, Listener>, data: unknown): Promise<unknown> {
    const waits: Promise<unknown>[] = [];
    listeners.get("message")!({ data, source: { id: "page", url: `${ORIGIN}/`, postMessage: () => {} }, waitUntil: (promise: Promise<unknown>) => { waits.push(promise); } });
    return Promise.all(waits);
  }

  const held = () => [...(storage.byName.get("ghostly-shell-B")?.entries.keys() ?? [])].sort();

  it("the install takes the browser's language only, so Arabic picked meanwhile is not kept", async () => {
    await activeWorker();
    expect(held()).toEqual(["/", "/assets/main-B.js"]);
  });

  it("the page names its language once controlled: the worker keeps every file of it in its own cache", async () => {
    const listeners = await activeWorker();
    await say(listeners, { type: "keep-language", language: "ar" });
    expect(held()).toEqual(["/", "/assets/ar-A1.js", "/assets/emojiNames_ar-B2.js", "/assets/main-B.js"]);
    expect(await storage.keys()).toEqual(["ghostly-shell-B"]);
  });

  it("files it already holds are not fetched again", async () => {
    const listeners = await activeWorker();
    await say(listeners, { type: "keep-language", language: "ar" });
    served = [];
    await say(listeners, { type: "keep-language", language: "ar" });
    expect(served).toEqual([]);
  });

  it("English (in the entry), a language the build does not have, or a name that is not one fetch nothing", async () => {
    const listeners = await activeWorker();
    served = [];
    for (const language of ["en", "xx", "__proto__", "constructor", 7, null]) await say(listeners, { type: "keep-language", language });
    expect(served).toEqual([]);
    expect(held()).toEqual(["/", "/assets/main-B.js"]);
  });

  it("offline, nothing is kept and nothing fails: the next controlled start asks again", async () => {
    const listeners = await activeWorker();
    online = false;
    await expect(say(listeners, { type: "keep-language", language: "ar" })).resolves.toBeDefined();
    expect(held()).toEqual(["/", "/assets/main-B.js"]);
    online = true;
    await say(listeners, { type: "keep-language", language: "ar" });
    expect(held()).toContain("/assets/ar-A1.js");
  });

  it("a profile's push worker caches nothing", async () => {
    const listeners = await activeWorker(`${ORIGIN}/push/p1/`);
    await say(listeners, { type: "keep-language", language: "ar" });
    expect(await storage.keys()).toEqual([]);
  });
});
