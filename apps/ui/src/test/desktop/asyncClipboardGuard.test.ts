import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CLIPBOARD_GUARD_SCRIPT } from "@ghostly/core";

// covers: services.desktop-viewer

/** `ASYNC_CLIPBOARD_GUARD` of a Desktop viewer window (apps/desktop/src/viewer.rs), as every frame of it runs it. */
const ASYNC_CLIPBOARD_GUARD = (() => {
  const rust = readFileSync(join(fileURLToPath(import.meta.url), "../../../../../desktop/src/viewer.rs"), "utf8");
  const found = /const ASYNC_CLIPBOARD_GUARD: &str = r#"([\s\S]*?)"#;/.exec(rust);
  if (!found) throw new Error("ASYNC_CLIPBOARD_GUARD is not in viewer.rs");
  return found[1];
})();

/**
 * A fake window for the guard: events carry an own `isTrusted` getter (as a browser's do) and are dispatched to the
 * window's capture listeners first, then the page's; `document.open()`, and a write once the page has loaded, run
 * HTML's document open steps, which take every listener of the document and of its window away. The Desktop runs the
 * clipboard guard first in each frame, then this one (`frame_guards`); a frame the page makes gets this one alone.
 */
function viewerWindow(guards: string[] = [CLIPBOARD_GUARD_SCRIPT, ASYNC_CLIPBOARD_GUARD]) {
  const listeners = new Map<string, ((event: Ev) => void)[]>();
  const loads: unknown[] = [];
  let parsing = false;
  let parse: (() => void) | null = null;
  const written: [string, string][] = [];
  let asked = 0;
  const openSteps = (doc: unknown) => {
    if (doc !== w.document) return;
    listeners.clear();
    loads.length = 0;
    parsing = true;
  };
  class Doc {
    execCommand(command: string) { return command !== ""; }
    open() { openSteps(this); return this; }
    close() { parsing = false; }
    write(html: string) { this.parsed("write", html); }
    writeln(html: string) { this.parsed("writeln", html); }
    parsed(name: string, html: string) {
      if (!parsing) openSteps(this);
      written.push([name, html]);
      if (html !== "") parse?.();
    }
  }
  class Ev { phase = 0; get eventPhase() { return this.phase; } get timeStamp() { return 10_000; } }
  const wrote: string[] = [];
  class Clipboard {
    writeText(text: string) { wrote.push(text); return Promise.resolve(); }
    write() { wrote.push("item"); return Promise.resolve(); }
    readText() { return Promise.resolve("kept"); }
    read() { return Promise.resolve([]); }
  }
  const w: Record<string, unknown> = {
    Reflect, Object, String, TypeError, Promise,
    DOMException,
    Document: Doc,
    Event: Ev,
    Clipboard,
    EventTarget: { prototype: { addEventListener(this: unknown, type: string, listener: (event: Ev) => void) {
      if (this === w.document && type === "load" && !loads.includes(listener)) loads.push(listener);
      if (this !== w) return;
      asked++;
      const there = listeners.get(type) ?? [];
      if (!there.includes(listener)) listeners.set(type, [...there, listener]);
    } } },
    Element: { prototype: {} },
    DocumentFragment: { prototype: {} },
    NodeList: { prototype: { get length() { return 0; } } },
    MutationObserver: class { observe() {} },
    get length() { return 0; },
    document: null,
    performance: { now: () => 10_000 },
  };
  Object.defineProperty(Doc.prototype, "defaultView", { get(this: Doc) { return this === w.document ? w : null; } });
  w.document = new Doc();
  for (const guard of guards) new Function("window", guard)(w);
  const doc = w.document as Doc;
  const board = new Clipboard();
  /** What a `writeText` in the page's own listener of one event ends in. */
  const tap = async (type: string, trusted = true) => {
    const event = new Ev();
    Object.defineProperty(event, "isTrusted", { get: () => trusted, enumerable: true });
    event.phase = 1;
    for (const listener of listeners.get(type) ?? []) listener(event);
    event.phase = 2;
    const asking = board.writeText(`bc1q-${type}`);
    event.phase = 0;
    return asking.then(() => "wrote", (e: Error) => e.name);
  };
  return {
    tap, listeners, loads, written, wrote,
    asked: () => asked,
    other: () => new Doc(),
    open: (on: object = doc) => { (Doc.prototype.open as (this: object) => unknown).call(on); },
    /** The page rewrites itself with `write` or `writeln` after it loaded; `during` runs as a script it wrote. */
    write: (name: "write" | "writeln", on: object = doc, during: (() => void) | null = null) => {
      parse = during;
      (Doc.prototype[name] as (this: object, html: string) => unknown).call(on, "<p>new</p>");
      parse = null;
      (on as Doc).close();
    },
  };
}

const TAPS = ["auxclick", "click", "contextmenu", "dblclick", "keydown", "keypress", "keyup", "mousedown", "mouseup", "pointerdown", "pointerup", "touchend", "touchstart"];

describe("a Desktop viewer window's async Clipboard API guard", () => {
  it("lets a write through in a tap only", async () => {
    const page = viewerWindow();
    expect(await page.tap("click")).toBe("wrote");
    expect(await page.tap("click", false)).toBe("NotAllowedError");
    expect(page.wrote).toEqual(["bc1q-click"]);
  });

  it("lets a write through in a tap again once the page rewrites itself with document.open()", async () => {
    // document.open() takes every listener of the window away: a copy button of the rewritten page writes on a tap
    // again, and still nothing outside one.
    for (const guards of [[CLIPBOARD_GUARD_SCRIPT, ASYNC_CLIPBOARD_GUARD], [ASYNC_CLIPBOARD_GUARD]]) {
      const page = viewerWindow(guards);
      page.open();
      for (const type of TAPS) expect(page.listeners.get(type), type).toHaveLength(guards.length);
      expect(page.loads).toHaveLength(guards.length);
      expect(await page.tap("click")).toBe("wrote");
      expect(await page.tap("keydown", false)).toBe("NotAllowedError");
      // Once more: each listener is there once, not twice.
      page.open();
      for (const type of TAPS) expect(page.listeners.get(type), type).toHaveLength(guards.length);
      expect(await page.tap("pointerdown")).toBe("wrote");
    }
  });

  it("lets a write through in a tap again once the page rewrites itself with document.write() after it loaded", async () => {
    for (const guards of [[CLIPBOARD_GUARD_SCRIPT, ASYNC_CLIPBOARD_GUARD], [ASYNC_CLIPBOARD_GUARD]]) {
      for (const name of ["write", "writeln"] as const) {
        const page = viewerWindow(guards);
        // A script the page wrote runs inside the write: the taps are listened for already.
        let during: string[] = [];
        page.write(name, undefined, () => { during = [...page.listeners.keys()]; });
        expect(during.filter((type) => TAPS.includes(type)).sort(), name).toEqual(TAPS);
        // The page's own text goes to the browser once, by the page's own call.
        expect(page.written.filter(([, html]) => html !== ""), name).toEqual([[name, "<p>new</p>"]]);
        expect(await page.tap("click"), name).toBe("wrote");
        expect(await page.tap("click", false), name).toBe("NotAllowedError");
      }
    }
  });

  it("asks nothing of the window for a document of its realm that is not its page", () => {
    const page = viewerWindow([ASYNC_CLIPBOARD_GUARD]);
    const asked = page.asked();
    page.open(page.other());
    page.write("write", page.other());
    expect(page.asked()).toBe(asked);
    expect(page.written).toEqual([["write", "<p>new</p>"]]);
  });
});
