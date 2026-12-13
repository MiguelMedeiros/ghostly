import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DesktopApp } from "./desktop";
import { desktopTestNetworkEnv } from "../../packages/cli/test/support/network";

/**
 * Ghostly Desktop on a Mac, driven without a WebDriver (WKWebView has none).
 *
 * The app is built once with the test driver compiled in (`apps/desktop/src/e2e_driver.rs`, debug builds with
 * `--features e2e-driver` only), then copied once per person with a bundle id of its own: WebKit keeps a
 * page's storage per bundle id, so two copies are two apps with nothing in common, like two Macs. Each copy
 * is started with `GHOSTLY_E2E_DRIVER=<port>`, and the driver runs scripts in its windows. Everything below
 * — a click, typing, reading text — is a script in the page, as WebDriver's `execute` would run it.
 *
 *   npm run desktop:macos:build
 *   npm run test:e2e:desktop-macos
 *
 * The copies stay out of the Dock and never take the focus (the driver sets that), read an empty clipboard,
 * and are removed with their WebKit data when they stop. See e2e/README.md → "Desktop on macOS".
 */

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));

/** The bundle ids of the copies begin with this; nothing else is ever removed from ~/Library. */
export const BUNDLE_PREFIX = "tools.ghostly.e2e.";

/** The app `npm run desktop:macos:build` makes, or `GHOSTLY_DESKTOP_APP`. */
export function macBundle(): string {
  const path = resolve(process.env.GHOSTLY_DESKTOP_APP ?? join(repositoryRoot, "target", "debug", "bundle", "macos", "Ghostly.app"));
  if (!existsSync(path)) {
    throw new Error(`No Desktop app at ${path}. Build one with the test driver first:\n  npm run desktop:macos:build\nor point GHOSTLY_DESKTOP_APP at one.`);
  }
  return path;
}

/** Where WebKit and macOS keep what an app with this bundle id wrote. */
function libraryPaths(bundleId: string): string[] {
  const library = join(homedir(), "Library");
  return [
    join(library, "WebKit", bundleId),
    join(library, "Caches", bundleId),
    join(library, "HTTPStorages", bundleId),
    join(library, "HTTPStorages", `${bundleId}.binarycookies`),
    join(library, "Application Support", bundleId),
    join(library, "Preferences", `${bundleId}.plist`),
    join(library, "Saved Application State", `${bundleId}.savedState`),
  ];
}

/**
 * What the copies share: the app's log and its files go by the identifier it was built with
 * (apps/desktop/tauri.e2e.conf.json), files in a folder per GHOSTLY_PROFILE. Removed before the apps start and after
 * they all stopped, never while one runs.
 */
export function forgetSharedData(): void {
  const build = BUNDLE_PREFIX.slice(0, -1);
  for (const path of [join(homedir(), "Library", "Logs", build), join(homedir(), "Library", "Application Support", build)]) {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

function forget(bundleId: string): void {
  if (!bundleId.startsWith(BUNDLE_PREFIX)) throw new Error(`Not a test bundle id: ${bundleId}`);
  for (const path of libraryPaths(bundleId)) rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/**
 * The WebKit processes in `lsof +c 0 -F pc` output (`p<pid>`, then `c<command>`): the pids of those holding a file open.
 * Only WebKit's are the app's own, writing what its page stored; another (Spotlight, say) is never waited for.
 */
export function webKitHolders(lsofOutput: string): number[] {
  const pids = new Set<number>();
  let pid: number | null = null;
  for (const line of lsofOutput.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("ccom.apple.WebKit.") && pid !== null) pids.add(pid);
  }
  return [...pids];
}

/** The WebKit processes holding a file of what an app with this bundle id stored (its storage, its cookies) open. */
function storageHolders(bundleId: string): number[] {
  const library = join(homedir(), "Library");
  const pids = new Set<number>();
  for (const dir of [join(library, "WebKit", bundleId), join(library, "HTTPStorages", bundleId)].filter((dir) => existsSync(dir))) {
    let out: string;
    try {
      out = execFileSync("lsof", ["+c", "0", "-F", "pc", "+D", dir], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: SYSTEM_TOOL_TIMEOUT });
    } catch (error) {
      // lsof exits 1 when no process holds a file there.
      const { status, stdout } = error as { status?: number | null; stdout?: string };
      if (typeof status !== "number") throw error;
      out = stdout ?? "";
    }
    for (const pid of webKitHolders(out)) pids.add(pid);
  }
  return [...pids];
}

/**
 * Waits until no WebKit process holds what the app that just quit stored, so a copy opened on the same data is the only
 * one using it. What the page wrote just before the quit is a matter for `untilStoredOnDisk`, which runs first.
 */
export async function untilStorageLetGo(holders: () => number[], { timeoutMs = 20_000, intervalMs = 250 } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const held = holders();
    if (held.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`WebKit (pid ${held.join(", ")}) still holds the app's storage ${timeoutMs / 1000} s after it quit: opened again now, the app would read it as it was before its last writes`);
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
}

/**
 * What one of WebKit's localStorage databases holds, from `sqlite3 -json … "select key, hex(value) as value from
 * ItemTable"`: WebKit keeps each value as UTF-16 (little-endian) in a blob. sqlite3 prints nothing for no rows.
 */
export function storedValues(sqliteJson: string): Record<string, string> {
  const values: Record<string, string> = {};
  if (!sqliteJson.trim()) return values;
  for (const { key, value } of JSON.parse(sqliteJson) as { key: string; value: string }[]) {
    values[key] = Buffer.from(value, "hex").toString("utf16le");
  }
  return values;
}

/**
 * The keys whose value in the page is not yet in any of the databases on disk (one per origin): written by the page,
 * not yet committed by WebKit. A key the page removed is not looked for.
 */
export function unwrittenKeys(page: Record<string, string>, disk: Record<string, string>[]): string[] {
  return Object.entries(page).filter(([key, value]) => !disk.some((stored) => stored[key] === value)).map(([key]) => key);
}

/** Every localStorage database WebKit keeps for an app with this bundle id (one per origin), as committed on disk. */
function localStorageOnDisk(bundleId: string): Record<string, string>[] {
  const root = join(homedir(), "Library", "WebKit", bundleId, "WebsiteData", "Default");
  if (!existsSync(root)) return [];
  const files: string[] = [];
  for (const salted of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
    for (const origin of readdirSync(join(root, salted.name), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
      const file = join(root, salted.name, origin.name, "LocalStorage", "localstorage.sqlite3");
      if (existsSync(file)) files.push(file);
    }
  }
  // Read only: what the network process has committed, never what it has yet to. A file busy at that moment reads as
  // empty, and is read again at the next try.
  return files.map((file) => {
    try {
      return storedValues(execFileSync("sqlite3", ["-readonly", "-json", file, "select key, hex(value) as value from ItemTable"],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: SYSTEM_TOOL_TIMEOUT }));
    } catch {
      return {};
    }
  });
}

/**
 * Waits until what the page holds in localStorage is on disk, before a quit that keeps it. WebKit's network process
 * commits the page's writes in a transaction it closes 500 ms after the first (SQLiteStorageArea's
 * `transactionDuration`), and an app quit inside that window loses them: SIGTERM, and Cmd+Q (`NSApp terminate:`) as
 * well. A Mac with a WKWebView that wrote a value and quit 250-400 ms later read the older value back after 6 of
 * 24 quits (12 of each); quit once the value was in its database (500-700 ms after the write), 25 of 25 read it back.
 * That is how menu-language.spec.ts chose Portuguese, quit and came back to a page in English.
 */
export async function untilStoredOnDisk(unwritten: () => Promise<string[]>, { timeoutMs = 10_000, intervalMs = 100 } = {}): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const keys = await unwritten();
    if (keys.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(`WebKit has not written ${keys.join(", ")} to disk ${timeoutMs / 1000} s after the page stored it: quit now, the app would lose it`);
    }
    await new Promise((done) => setTimeout(done, intervalMs));
  }
}

/**
 * Quits an app whose data is kept for opening it again: once what its page stored is on disk (`unwritten` empty), then
 * the quit, then until WebKit lets go of the files (`holders` empty).
 */
export async function quitKeeping(steps: { unwritten: () => Promise<string[]>; quit: () => Promise<void>; holders: () => number[] },
  options: { storedTimeoutMs?: number; letGoTimeoutMs?: number; intervalMs?: number } = {}): Promise<void> {
  await untilStoredOnDisk(steps.unwritten, { timeoutMs: options.storedTimeoutMs, intervalMs: options.intervalMs });
  await steps.quit();
  await untilStorageLetGo(steps.holders, { timeoutMs: options.letGoTimeoutMs, intervalMs: options.intervalMs });
}

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

/** A synchronous command blocks the worker, so the test's own timeout cannot end it: without this a hang names no test. */
const SYSTEM_TOOL_TIMEOUT = 2 * 60_000;

/** A copy of the app with a bundle id of its own, ad-hoc signed again (its Info.plist changed). */
function copyApp(source: string, name: string, parent = tmpdir()): { app: string; bundleId: string; remove: () => void } {
  mkdirSync(parent, { recursive: true });
  // Its real path: macOS's temporary folder is under /var, a link to /private/var, and Tauri takes an app started
  // through a link for no app at all (tauri-utils StartingBinary): its resource folder is an "unknown path", so the
  // copy ran without its packaged runtime and HyperDHT never started.
  const dir = mkdtempSync(join(realpathSync(parent), `ghostly-mac-${name}-`));
  const app = join(dir, `Ghostly-${name}.app`);
  const bundleId = `${BUNDLE_PREFIX}${name}`;
  execFileSync("ditto", [source, app], { timeout: SYSTEM_TOOL_TIMEOUT });
  execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :CFBundleIdentifier ${bundleId}`, join(app, "Contents", "Info.plist")], { timeout: SYSTEM_TOOL_TIMEOUT });
  execFileSync("codesign", ["--force", "--deep", "--sign", "-", app], { stdio: "ignore", timeout: SYSTEM_TOOL_TIMEOUT });
  const remove = () => {
    // Started outside a temporary folder, macOS registers the copy with Launch Services: forgotten with the
    // copy, so no record points at a folder that is gone.
    try { execFileSync(LSREGISTER, ["-u", app], { stdio: "ignore", timeout: SYSTEM_TOOL_TIMEOUT }); } catch { /* never registered */ }
    rmSync(dir, { recursive: true, force: true });
  };
  return { app, bundleId, remove };
}

/** Wraps a function body (`arguments[0]`… are `args`) so the page answers with JSON, or with what it threw. */
const syncScript = (body: string, args: unknown[]) =>
  `(() => { try { const value = (function () { ${body}\n }).apply(null, ${JSON.stringify(args)});
    return JSON.stringify({ ok: true, value: value === undefined ? null : value }); }
  catch (error) { return JSON.stringify({ ok: false, error: (error && error.message ? error.name + ": " + error.message : String(error)) }); } })()`;

/** One app's driver: scripts in its windows, by label (`main` is Ghostly's own). */
export class MacDriver implements DesktopApp {
  private asyncIds = 0;
  private readonly endpoint: string;
  private readonly token: string;
  readonly window: string;

  constructor(endpoint: string, token: string, window = "main") {
    this.endpoint = endpoint;
    this.token = token;
    this.window = window;
  }

  /** The same app's driver, in another of its windows (a contact's app opens in one). */
  in(window: string): MacDriver {
    return new MacDriver(this.endpoint, this.token, window);
  }

  async windows(): Promise<string[]> {
    return (await this.request("GET", "/windows")) as string[];
  }

  /**
   * What the Ghostly window's close button (or Cmd+W), a click on the Dock icon and an app menu item do, through the
   * app's own handlers (apps/desktop/src/app_window.rs): the app under test never takes the focus, so no real key
   * press or click reaches it. `menu` answers whether the item was one of the page's commands.
   */
  async close(): Promise<void> {
    await this.request("POST", "/close", {});
  }

  async reopen(): Promise<void> {
    await this.request("POST", "/reopen", {});
  }

  async menu(id: string): Promise<boolean> {
    return (await this.request("POST", "/menu", id)) as boolean;
  }

  /** The menu bar's titles as they stand (`GET /menu`): each submenu's title with its items', separators left out. */
  async menuTitles(): Promise<[string, string[]][]> {
    return (await this.request("GET", "/menu")) as [string, string[]][];
  }

  /**
   * Every link the app handed to the system so far, in order, exactly as `open` would have received it. The app under
   * the driver writes them down instead of opening them (`launch` in apps/desktop/src/commands.rs), so no browser starts.
   */
  async opened(): Promise<string[]> {
    return (await this.request("GET", "/opened")) as string[];
  }

  /**
   * What the system shows of the Ghostly window (`GET /window` in apps/desktop/src/e2e_driver.rs): whether it is on screen,
   * its title bar's appearance, and the label on the app's Dock icon (null when there is none).
   */
  async windowState(): Promise<{ visible: boolean | null; theme: "light" | "dark" | null; badge: string | null }> {
    return (await this.request("GET", "/window")) as { visible: boolean | null; theme: "light" | "dark" | null; badge: string | null };
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await fetch(`${this.endpoint}${path}`, {
      method,
      headers: { "x-ghostly-e2e": this.token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const payload = (await response.json()) as unknown;
    if (!response.ok) throw new Error(`${method} ${path}: ${(payload as { error?: string }).error ?? response.status}`);
    return payload;
  }

  async execute<T = unknown>(script: string, ...args: unknown[]): Promise<T> {
    const raw = await this.request("POST", "/eval", { window: this.window, script: syncScript(script, args) });
    if (typeof raw !== "string") throw new Error(`The page gave no answer (${JSON.stringify(raw)}): is it still loading, or is the script not valid JavaScript?`);
    const answer = JSON.parse(raw) as { ok: boolean; value?: T; error?: string };
    if (!answer.ok) throw new Error(answer.error);
    return answer.value as T;
  }

  /** As `execute`, for a body that calls `arguments[arguments.length - 1]` with its result later. */
  async executeAsync<T = unknown>(script: string, ...args: unknown[]): Promise<T> {
    const id = `a${++this.asyncIds}`;
    // The body goes into the source, not through `new Function`: the page's policy has no 'unsafe-eval'.
    await this.execute(
      `const [id, args] = arguments;
       const results = (window.__e2eAsync ??= {});
       const done = (value) => { results[id] = { ok: true, value: value === undefined ? null : value }; };
       try { (function () { ${script}\n }).apply(null, [...args, done]); }
       catch (error) { results[id] = { ok: false, error: (error && error.message ? error.name + ": " + error.message : String(error)) }; }`,
      id, args,
    );
    const deadline = Date.now() + 120_000;
    for (;;) {
      const result = await this.execute<{ ok: boolean; value?: T; error?: string } | null>(
        `const r = window.__e2eAsync?.[arguments[0]] ?? null; if (r) delete window.__e2eAsync[arguments[0]]; return r;`, id);
      if (result) {
        if (!result.ok) throw new Error(result.error);
        return result.value as T;
      }
      if (Date.now() > deadline) throw new Error("The page's async script never finished");
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  /**
   * Reloads the page and waits for the document that comes after it. `location.reload()` returns at once and the old
   * document goes on answering, `complete`, until the new one takes its place: the old window is marked, and the page
   * has reloaded once a document without the mark has loaded. A script started before that is lost with the old document.
   */
  async reload(timeout = 30_000): Promise<void> {
    await this.execute(`window.__e2eReloading = true; location.reload();`);
    const deadline = Date.now() + timeout;
    for (;;) {
      // No answer while the page is between two documents.
      const loaded = await this.execute<boolean>(`return !window.__e2eReloading && document.readyState === "complete";`).catch(() => false);
      if (loaded) return;
      if (Date.now() > deadline) throw new Error("The page did not reload");
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  text(selector: string): Promise<string | null> {
    return this.execute(`const e = document.querySelector(arguments[0]); return e ? e.innerText : null;`, selector);
  }

  attribute(selector: string, name: string): Promise<string | null> {
    return this.execute(`const e = document.querySelector(arguments[0]); return e ? e.getAttribute(arguments[1]) : null;`, selector, name);
  }

  title(): Promise<string> {
    return this.execute(`return document.title;`);
  }

  /**
   * Waits for a match, as a Playwright click does: the page draws what an action asks for a moment after it
   * (a hash change, a dialog), and a click or keys sent before would be lost. Throws after `timeout`.
   */
  private async present(selector: string, timeout = 10_000): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!(await this.execute<boolean>(`return !!document.querySelector(arguments[0]);`, selector))) {
      if (Date.now() > deadline) return;
      await new Promise((done) => setTimeout(done, 100));
    }
  }

  /** The pointer's events on the element, then its click: what a press sends, where it lands. */
  async click(selector: string): Promise<void> {
    await this.present(selector);
    await this.execute(
      `const e = document.querySelector(arguments[0]);
       if (!e) throw new Error("Nothing to click at " + arguments[0]);
       e.scrollIntoView({ block: "center" });
       const init = { bubbles: true, cancelable: true, composed: true, button: 0, pointerType: "mouse", isPrimary: true };
       e.dispatchEvent(new PointerEvent("pointerdown", init)); e.dispatchEvent(new MouseEvent("mousedown", init));
       if (typeof e.focus === "function") e.focus();
       e.dispatchEvent(new PointerEvent("pointerup", init)); e.dispatchEvent(new MouseEvent("mouseup", init));
       e.click();`,
      selector,
    );
  }

  /**
   * Types into the first match. React reads a field's value through its own setter, so the text is set with the
   * native one and announced with an `input` event. `` (WebDriver's Enter) is a key press.
   */
  async type(selector: string, text: string): Promise<void> {
    await this.present(selector);
    await this.execute(
      `const [selector, text] = arguments;
       const e = document.querySelector(selector);
       if (!e) throw new Error("Nothing to type into at " + selector);
       e.focus();
       const proto = e instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
       const set = Object.getOwnPropertyDescriptor(proto, "value").set;
       for (const part of text.split(/(\\uE007)/)) {
         if (part === "\\uE007") {
           const key = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
           const go = e.dispatchEvent(new KeyboardEvent("keydown", key));
           e.dispatchEvent(new KeyboardEvent("keypress", key));
           e.dispatchEvent(new KeyboardEvent("keyup", key));
           if (go && e instanceof HTMLInputElement && e.form) e.form.requestSubmit();
         } else if (part) {
           set.call(e, e.value + part);
           e.dispatchEvent(new InputEvent("input", { bubbles: true, data: part, inputType: "insertText" }));
         }
       }`,
      selector, text,
    );
  }
}

export interface MacDesktopOptions {
  /** Names the copy (its bundle id is `tools.ghostly.e2e.<name>`) and, unless `profile` says otherwise, its GHOSTLY_PROFILE. */
  name: string;
  profile?: string;
  /** The driver's port on 127.0.0.1. */
  port: number;
  /** The folder the copy goes in: a temporary one unless said (macOS treats an app in one differently). */
  folder?: string;
  env?: Record<string, string>;
  /**
   * Start on what an earlier copy of this name left behind (it was stopped with `stop({ keep: true })`): its WebKit
   * storage is not forgotten first. For a test of what survives the app being quit and opened again.
   */
  keepData?: boolean;
}

export interface MacDesktop {
  app: MacDriver;
  bundleId: string;
  /** Where the copy is (a temporary folder). */
  bundle: string;
  /** What the app printed, for the report when something fails. */
  log: string[];
  /** The app's own process (its WKWebView runs in WebKit processes of their own). */
  pid?: number;
  /**
   * Quits the app. `keep` leaves its data, for opening the same copy again with `keepData`: the quit waits until WebKit
   * has written what the page stored (`untilStoredOnDisk`), and returns once WebKit let go of it (`untilStorageLetGo`).
   */
  stop(options?: { keep?: boolean }): Promise<void>;
}

/** Copies, starts and waits for one app; `stop` quits it and removes the copy and everything it stored. */
export async function openMacDesktop(options: MacDesktopOptions): Promise<MacDesktop> {
  if (process.platform !== "darwin") throw new Error("openMacDesktop runs on macOS only");
  const source = macBundle();
  const copy = copyApp(source, options.name, options.folder);
  // A fresh app: nothing left from an earlier run that stopped halfway (unless asked to start on it).
  if (!options.keepData) forget(copy.bundleId);
  const executable = join(copy.app, "Contents", "MacOS", readdirSync(join(copy.app, "Contents", "MacOS"))[0]);
  const token = randomBytes(16).toString("hex");
  const log: string[] = [];
  const child: ChildProcess = spawn(executable, [], {
    stdio: ["ignore", "pipe", "pipe"],
    // This machine only: a dead Pkarr relay (and so no Mainline DHT), HyperDHT bootstrap and Iroh relay unless the
    // test brings its own on loopback (packages/cli/test/support/network.ts; GHOSTLY_TEST_PUBLIC_NET=1 opts out).
    env: desktopTestNetworkEnv({
      // Never a new profile's default Mainnet wallets (#682), as the e2e bundle id already says.
      GHOSTLY_E2E: "1",
      GHOSTLY_PROFILE: options.profile ?? `e2e-${options.name}`,
      GHOSTLY_E2E_DRIVER: String(options.port),
      GHOSTLY_E2E_DRIVER_TOKEN: token,
    }, options.env),
  });
  for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk: Buffer) => log.push(chunk.toString()));
  let exited: number | null | undefined;
  const gone = new Promise<void>((done) => child.on("exit", (code) => { exited = code; done(); }));

  const app = new MacDriver(`http://127.0.0.1:${options.port}`, token);
  const kill = async () => {
    if (exited !== undefined) return;
    child.kill("SIGTERM");
    await Promise.race([gone, new Promise((done) => setTimeout(done, 5_000))]);
    if (exited === undefined) { child.kill("SIGKILL"); await gone; }
  };
  // What the page holds in localStorage and WebKit has not committed to disk yet. Nothing when the app is gone, or its
  // page does not answer: there is nothing left to wait for then.
  const unwritten = async (): Promise<string[]> => {
    if (exited !== undefined) return [];
    let page: Record<string, string>;
    try {
      page = await app.execute<Record<string, string>>(
        `const all = {}; for (let i = 0; i < localStorage.length; i++) { const key = localStorage.key(i); all[key] = localStorage.getItem(key); } return all;`);
    } catch {
      return [];
    }
    return unwrittenKeys(page, localStorageOnDisk(copy.bundleId));
  };

  const cleanup = async ({ keep = false } = {}) => {
    // Kept for opening again: quit once WebKit has written what the page stored, and opened again once it let go of it.
    if (keep) await quitKeeping({ unwritten, quit: kill, holders: () => storageHolders(copy.bundleId) });
    else { await kill(); forget(copy.bundleId); copy.remove(); }
  };

  try {
    // The driver listens as soon as the app is set up; the page answers once it has loaded.
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (exited !== undefined) throw new Error(`The app exited (${exited}) before it could be driven:\n${log.join("")}`);
      try {
        if ((await app.execute<string>(`return document.readyState;`)) === "complete") break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
      await new Promise((done) => setTimeout(done, 250));
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
  return { app, bundleId: copy.bundleId, bundle: copy.app, log, pid: child.pid, stop: cleanup };
}
