// covers: desktop.window, app.i18n
import { describe, expect, it } from "vitest";
import { untilStorageLetGo, webKitHolders } from "../../../e2e/support/desktopMac";

/*
 * `stop({ keep: true })` (e2e/support/desktopMac.ts) returns once no WebKit process holds what the app stored. WebKit's
 * network process writes localStorage in batches and commits the rest only after the app is gone: a copy opened on the
 * same data before that read the page's last writes as they were before. That is how desktop-macos/menu-language.spec.ts
 * chose Portuguese, quit, and came back to a page (and so a menu bar) in English.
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
