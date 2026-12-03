// covers: desktop.window, app.i18n
import { describe, expect, it } from "vitest";
import { quitKeeping, storedValues, untilStorageLetGo, untilStoredOnDisk, unwrittenKeys, webKitHolders } from "../../../e2e/support/desktopMac";

/*
 * `stop({ keep: true })` (e2e/support/desktopMac.ts) quits once what the page stored in localStorage is on disk, and
 * returns once no WebKit process holds it. WebKit's network process commits the page's writes 500 ms after the first
 * one, and an app quit before that (SIGTERM, or Cmd+Q) loses them: menu-language.spec.ts chose Portuguese, quit, and
 * came back to a page (and so a menu bar) in English, even once the harness waited for WebKit to let go of the files.
 */

/** What `lsof +c 0 -F pc +D ~/Library/WebKit/<bundle id>` prints while the quit app's network process still writes. */
const HELD = [
  "p55385", "ccom.apple.WebKit.Networking", "ftxt", "f8", "f9",
  "p612", "cmdworker_shared", "f3",
  "p55390", "ccom.apple.WebKit.WebContent", "f4",
  "",
].join("\n");

describe("webKitHolders", () => {
  it("names the WebKit processes holding the app's storage, and no other", () => {
    expect(webKitHolders(HELD)).toEqual([55385, 55390]);
  });

  it("names none once they let go (lsof prints nothing)", () => {
    expect(webKitHolders("")).toEqual([]);
  });
});

describe("untilStorageLetGo", () => {
  it("waits while WebKit still holds the storage, and returns once it lets go", async () => {
    let probes = 0;
    const holders = () => (++probes < 4 ? [55385] : []);

    await untilStorageLetGo(holders, { timeoutMs: 5_000, intervalMs: 5 });

    expect(probes).toBe(4);
  });

  it("returns at once when nothing holds it", async () => {
    let probes = 0;
    await untilStorageLetGo(() => { probes++; return []; }, { timeoutMs: 5_000, intervalMs: 5 });
    expect(probes).toBe(1);
  });

  it("says which process held it when it never lets go, rather than opening the app on half-written data", async () => {
    await expect(untilStorageLetGo(() => [55385], { timeoutMs: 50, intervalMs: 5 })).rejects.toThrow("WebKit (pid 55385) still holds the app's storage");
  });
});

/** `sqlite3 -json` on a localstorage.sqlite3 the Mac's WebKit wrote: each value is UTF-16 LE ("en", then "pt"). */
const SETTINGS_EN = JSON.stringify({ language: "en" });
const SETTINGS_PT = JSON.stringify({ language: "pt" });
const hex = (text: string) => Buffer.from(text, "utf16le").toString("hex").toUpperCase();
const DISK_EN = JSON.stringify([{ key: "ghostly_e2e-menu-language_app_settings", value: hex(SETTINGS_EN) }, { key: "k", value: "7600310035003400" }]);

describe("storedValues", () => {
  it("reads WebKit's UTF-16 blobs back as the page's strings", () => {
    expect(storedValues(DISK_EN)).toEqual({ "ghostly_e2e-menu-language_app_settings": SETTINGS_EN, k: "v154" });
  });

  it("reads a database with no rows (sqlite3 prints nothing) as empty", () => {
    expect(storedValues("")).toEqual({});
    expect(storedValues("\n")).toEqual({});
  });
});

describe("unwrittenKeys", () => {
  const key = "ghostly_e2e-menu-language_app_settings";

  it("names a key whose value in the page is not the one on disk yet: Portuguese chosen, English still stored", () => {
    expect(unwrittenKeys({ [key]: SETTINGS_PT, k: "v154" }, [storedValues(DISK_EN)])).toEqual([key]);
  });

  it("names a key not on disk at all, and none once every value is there, in any origin's database", () => {
    expect(unwrittenKeys({ fresh: "1" }, [])).toEqual(["fresh"]);
    expect(unwrittenKeys({ [key]: SETTINGS_PT, fresh: "1" }, [{ other: "x" }, { [key]: SETTINGS_PT, fresh: "1" }])).toEqual([]);
  });
});

describe("untilStoredOnDisk", () => {
  it("waits while the page's writes are not on disk, and returns once they are", async () => {
    let probes = 0;
    await untilStoredOnDisk(async () => (++probes < 3 ? ["settings"] : []), { timeoutMs: 5_000, intervalMs: 5 });
    expect(probes).toBe(3);
  });

  it("says which keys never reached the disk, rather than quitting and losing them", async () => {
    await expect(untilStoredOnDisk(async () => ["ghostly_app_settings"], { timeoutMs: 50, intervalMs: 5 }))
      .rejects.toThrow("WebKit has not written ghostly_app_settings to disk");
  });
});

describe("quitKeeping", () => {
  it("quits only once what the page stored is on disk, then waits for WebKit to let go of it", async () => {
    const steps: string[] = [];
    let writes = 2;
    let held = 2;
    await quitKeeping({
      unwritten: async () => { steps.push("on disk?"); return writes-- > 0 ? ["settings"] : []; },
      quit: async () => { steps.push("quit"); },
      holders: () => { steps.push("held?"); return held-- > 0 ? [55385] : []; },
    }, { intervalMs: 5 });

    expect(steps).toEqual(["on disk?", "on disk?", "on disk?", "quit", "held?", "held?", "held?"]);
  });

  it("never quits when the page's writes do not reach the disk", async () => {
    let quit = false;
    await expect(quitKeeping({ unwritten: async () => ["settings"], quit: async () => { quit = true; }, holders: () => [] },
      { storedTimeoutMs: 30, intervalMs: 5 })).rejects.toThrow("WebKit has not written settings");
    expect(quit).toBe(false);
  });
});
