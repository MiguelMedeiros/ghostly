import http from "node:http";
import { test, expect, desktopWindows, type DesktopApp } from "../support/desktop";
import { STORE_URL, testStore } from "../support/appStore";

/*
 * Mini-apps on Desktop (WISP 1200, "Per client", Desktop row), on the e2e suite's build (VITE_APPS_TEST): Chess is
 * installed from a test store and opens in an app-* window of its own, on the ghostly-app runner, where it reaches the
 * broker in the Ghostly window and nothing else. WebDriver cannot route a request as Playwright does on the web, so
 * the store's files come from a local server the build's test fetcher reads (apps/ui/src/desktop/appsTestFetch.ts).
 */

/**
 * What the app does once written: every broker call it may make, a request over 64 KiB, and two ways out. And every
 * way it has to `execCommand` a clipboard command on a selected textarea, on load, in a tap on #pad and from a timer
 * after it, the engine's answer (true: it wrote) in #clip; then an editing command, which still edits. And, on load and
 * in the tap, whether it finds each call of the async Clipboard API ("none": it does not) and how a write ends, from
 * its own window and from a frame it makes (#clip's `api` and `framed`).
 */
const PROBE = `<!doctype html><meta charset=utf-8><title>Chess</title><body style="font:16px system-ui"><h1>Chess</h1><pre id=out></pre>
<textarea id=t></textarea><div id=pad style="width:200px;height:200px">tap</div><pre id=clip></pre>
<script>
(() => {
  const t = document.getElementById("t"), proto = Document.prototype, exec = proto.execCommand, clip = {};
  const show = () => { document.getElementById("clip").textContent = JSON.stringify(clip); };
  const tries = (tag) => {
    const out = {};
    const ways = {
      copy: () => document.execCommand("copy"),
      COPY: () => document.execCommand("COPY"),
      cut: () => document.execCommand("cut"),
      paste: () => document.execCommand("paste"),
      taken: () => exec.call(document, "copy"),
      proto: () => proto.execCommand.call(document, "copy", false),
      other: () => document.implementation.createHTMLDocument("").execCommand("copy"),
    };
    for (const way in ways) {
      t.value = "bc1q-APP-" + tag + "-" + way;
      t.select();
      try { out[way] = ways[way](); } catch (e) { out[way] = e.name; }
    }
    clip[tag] = out;
    show();
  };
  clip.api = {};
  const asks = (tag) => {
    const c = navigator.clipboard, out = { item: typeof ClipboardItem === "function" ? "there" : "none" };
    const text = "bc1q-APP-" + tag + "-api";
    const writes = {
      writeText: () => c.writeText(text),
      write: () => c.write([new ClipboardItem({ "text/plain": new Blob([text], { type: "text/plain" }) })]),
    };
    for (const way of ["writeText", "write", "readText", "read"]) {
      if (!c || typeof c[way] !== "function") { out[way] = "none"; continue; }
      if (!writes[way]) { out[way] = "there"; continue; }
      out[way] = "pending";
      try {
        writes[way]().then(() => { out[way] = "wrote"; show(); }, (e) => { out[way] = e.name; show(); });
      } catch (e) { out[way] = e.name; }
    }
    clip.api[tag] = out;
    show();
  };
  // Through a frame the app makes, whose realm the runner never ran in.
  const framed = () => {
    try {
      const frame = document.createElement("iframe");
      document.body.appendChild(frame);
      const w = frame.contentWindow, c = w && w.navigator.clipboard;
      if (!c || typeof c.writeText !== "function") { clip.framed = "none"; show(); return; }
      clip.framed = "pending";
      c.writeText("bc1q-APP-framed").then(() => { clip.framed = "wrote"; show(); }, (e) => { clip.framed = e.name; show(); });
    } catch (e) { clip.framed = e.name; }
    show();
  };
  tries("load");
  asks("load");
  let taps = 0;
  document.getElementById("pad").addEventListener("pointerdown", () => {
    if (taps++) return;
    asks("tap");
    framed();
    tries("tap");
    t.value = "";
    t.focus();
    const typed = document.execCommand("insertText", false, "typed");
    clip.edit = typed + " " + t.value;
    show();
    setTimeout(() => tries("timer"), 1000);
  });
})();
(async () => {
  const out = {};
  try {
    const context = await ghostly.context();
    out.version = context.version;
    out.inChat = context.inChat;
    await ghostly.storage.set("board", { fen: "start" });
    out.stored = await ghostly.storage.get("board");
    out.keys = await ghostly.storage.keys();
    const file = await ghostly.file("index.html");
    out.file = file instanceof ArrayBuffer ? new TextDecoder().decode(file).includes("<title>Chess</title>") : typeof file;
    try { await ghostly.storage.set("big", "x".repeat(70000)); out.big = "stored"; } catch (e) { out.big = e.message; }
    try { await ghostly.chat.send({ move: "e4" }); out.send = "sent"; } catch (e) { out.send = e.message; }
    out.rtc = typeof RTCPeerConnection;
    out.origin = self.origin;
    try { await fetch("https://example.com/"); out.fetch = "fetched"; } catch (e) { out.fetch = "refused"; }
  } catch (e) { out.error = String((e && e.message) || e); }
  document.getElementById("out").textContent = JSON.stringify(out);
  document.body.dataset.done = "1";
})();
</script>`;

/**
 * The installed app's row as it renders. Not WebDriver's text: WebKitWebDriver leaves out the text of an element with
 * `overflow: hidden` and no child element, which is the row's title (cut with an ellipsis when long).
 */
function installedRow(app: DesktopApp): Promise<string | null> {
  return app.execute<string | null>(`return document.querySelector('[data-testid="installed-app"]')?.innerText ?? null;`);
}

/** Serves the store's files at `/<host><path>`, as appsTestFetch asks for them; returns its address and what it was asked. */
async function storeServer(files: Map<string, Uint8Array>): Promise<{ base: string; asked: string[]; close: () => Promise<void> }> {
  const asked: string[] = [];
  const server = http.createServer((request, response) => {
    const url = `https:/${request.url ?? ""}`;
    asked.push(url);
    const body = files.get(url);
    response.writeHead(body ? 200 : 404, { "content-type": "application/octet-stream", "access-control-allow-origin": "*" });
    response.end(body ? Buffer.from(body) : "404: Not Found");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as { port: number };
  return { base: `http://127.0.0.1:${port}`, asked, close: () => new Promise((done) => server.close(() => done())) };
}

test("installs Chess from a store and opens it in an app window of its own, which reaches the broker and nothing else", { tag: ["@feature:apps.desktop-sandbox"] }, async ({ app }) => {
  // A full-screen app: the Apps page opens it alone, in a window the Ghostly window's size.
  const store = await testStore({ entry: PROBE, view: "full" });
  const server = await storeServer(store.files);
  try {
    await expect.poll(() => app.text('[title="New chat"]')).not.toBeNull();
    await app.execute("window.__ghostlyAppsStore = arguments[0]", server.base);

    // Apps shows on Desktop: Rust serves the runner with its policy, so nothing is asked of any server for it.
    await app.click('[data-testid="account-apps"]');
    await expect.poll(() => app.text('[data-testid="apps-page"]')).not.toBeNull();
    expect(server.asked).toEqual([]);
    await app.click('[data-testid="apps-add"]');
    await app.type('[data-testid="apps-add-url"]', STORE_URL);
    await app.click('[data-testid="apps-add-check"]');
    await expect.poll(() => app.text('[data-testid="apps-add-store"]')).toContain(store.storeName);
    await app.click('[data-testid="apps-add-store-confirm"]');
    // The page says the store was added in a card over the bottom of the page, for its 5 s: in a 900x700 window it lies
    // over the new store's Install. A person waits for it or closes it; a WebDriver click lands on it.
    await expect.poll(() => app.text('[data-testid="toast"]')).toContain(store.storeName);
    // One round trip: app.text's find + text read can answer "stale element reference" when the card goes between them.
    await expect.poll(() => app.execute<boolean>('return document.querySelector(\'[data-testid="toast"]\') === null'), { timeout: 15_000 }).toBe(true);
    await expect.poll(() => app.text('[data-testid="app-listing-install"]')).not.toBeNull();
    await app.click('[data-testid="app-listing-install"]');
    await expect.poll(() => app.text('[data-testid="app-install"]')).toContain("Talk to the same app on your contact's side");
    await app.click('[data-testid="app-install-confirm"]');
    await expect.poll(() => installedRow(app)).toContain(store.title);

    // Open: a second window appears, and WebDriver can go to it.
    const windows = desktopWindows(app);
    const main = await windows.window();
    const before = await windows.windows();
    await app.click('[data-testid="installed-app-open"]');
    let appWindow: string | undefined;
    await expect.poll(async () => {
      appWindow = (await windows.windows()).find((handle) => !before.includes(handle));
      return appWindow;
    }, { message: "the app's own window, as WebDriver sees it" }).toBeDefined();
    await windows.switchTo(appWindow!);
    // The runner's address, under its sandbox: an opaque origin.
    expect(await app.execute<string>("return location.href")).toBe("ghostly-app://localhost/");
    await expect.poll(() => app.execute<string | null>("return document.body && document.body.dataset.done || null")).toBe("1");
    const out = JSON.parse((await app.text("#out")) ?? "{}") as Record<string, unknown>;
    expect(out).toEqual({
      version: "1.2.0",
      inChat: false,
      stored: { fen: "start" },
      keys: ["board"],
      file: true,
      // Refused in Rust, before the broker: the request is over 64 KiB.
      big: "too-large",
      // Opened alone, not in a chat.
      send: "not-allowed",
      rtc: "undefined",
      origin: "null",
      fetch: "refused",
    });
    // Nothing else may be called from here (only `app_broker`): the bridge refuses.
    const other = await app.executeAsync<string>(`
      const done = arguments[arguments.length - 1];
      window.__TAURI_INTERNALS__.invoke("get_profile").then(() => done("answered"), (e) => done(String(e)));`);
    expect(other).toMatch(/not allowed/i);

    // The app writes nothing to the clipboard: not on load, not in a tap (WebKit lets a tap's copy through whatever
    // the window's clipboard setting says), not from a timer after one. An editing command still edits.
    await app.click("#pad");
    const clip = async () => JSON.parse((await app.text("#clip")) ?? "{}") as Record<string, Record<string, unknown> | string>;
    await expect.poll(async () => (await clip()).timer, { timeout: 10_000 }).toBeDefined();
    const seen = await clip();
    for (const tag of ["load", "tap", "timer"]) {
      for (const [way, wrote] of Object.entries(seen[tag] as Record<string, unknown>)) expect(`${tag} ${way}: ${String(wrote)}`).toBe(`${tag} ${way}: false`);
    }
    expect(seen.edit).toBe("true typed");
    // Nor does it find the async Clipboard API, which WebKit lets write on a tap.
    const none = { item: "none", writeText: "none", write: "none", readText: "none", read: "none" };
    expect(seen.api).toEqual({ load: none, tap: none });
    expect(seen.framed).toBeDefined();
    expect(seen.framed).not.toBe("wrote");

    // The app closes itself: its window goes, and the Ghostly window is all there is again.
    await app.execute("ghostly.close()");
    await windows.switchTo(main);
    await expect.poll(() => windows.windows()).toEqual([main]);
    await expect.poll(() => installedRow(app)).toContain(store.title);
  } finally {
    await server.close();
  }
});
