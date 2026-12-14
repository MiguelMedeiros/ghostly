import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { idbPickStore, webLinkedFiles, type PickSheetText, type Picked } from "../../lib/apps/webFiles";

// covers: apps.linked-files

/**
 * A pick on its way when its app's links are forgotten (Uninstall, an update that asks again, Clear all data) or its
 * app stops (the lock screen, Clear all data) keeps nothing: no link on the page, no pick in the profile's database.
 * Nor is the app's sheet free again before the browser's own picker answered.
 */
const text: PickSheetText = {
  ask: () => "Cinema asks to read a folder",
  choose: () => "Choose a folder",
  note: () => "Nothing is copied",
  cancel: "Cancel",
  askAgain: () => "Again",
  allow: "Allow",
  notNow: "Not now",
};
const REF = "pubkeyalpha/cinema";
const file = () => new File(["x"], "x", { lastModified: 1 });
/** Many files, so the pick takes them in several chunks. */
const picked = (count: number): Picked => ({
  files: Array.from({ length: count }, (_, i) => ({ path: `Films/${i}.mp4`, file: file() })),
  keep: { dir: { name: "Films" } as FileSystemDirectoryHandle },
});

afterEach(() => { document.body.replaceChildren(); });

describe("a pick its app's links went from meanwhile", () => {
  it("forgotten while the person picks: no link, nothing kept", async () => {
    const store = idbPickStore(() => "ghostly-test-files-forgotten");
    let answer!: (value: Picked) => void;
    const host = webLinkedFiles({ text: () => text, store, ask: () => new Promise((resolve) => { answer = resolve; }) });
    const pick = host.pick(REF, "Cinema", { folder: true, accept: [] });
    await host.forget(REF, "all");
    answer(picked(10_000));
    await expect(pick).rejects.toThrow(/^cancelled: /);
    expect(await host.list(REF, "Cinema", undefined, false)).toEqual([]);
    expect(await store.all(REF)).toEqual([]);
  });

  it("its app stopped while the person picks: no link, nothing kept", async () => {
    const store = idbPickStore(() => "ghostly-test-files-stopped");
    const app = new AbortController();
    // A host whose sheet answers after its app stopped (the browser's picker was already up).
    const host = webLinkedFiles({ text: () => text, store, ask: async () => { app.abort(); return picked(10_000); } });
    await expect(host.pick(REF, "Cinema", { folder: true, accept: [] }, app.signal)).rejects.toThrow(/^cancelled: /);
    expect(await host.list(REF, "Cinema", undefined, false)).toEqual([]);
    expect(await store.all(REF)).toEqual([]);
  });

  it("its app stopped while the browser's picker is up: the app asks again only once the picker answered", async () => {
    let answer!: (value: Picked | null) => void;
    let opened = 0;
    const host = webLinkedFiles({ text: () => text, picker: () => { opened++; return new Promise((resolve) => { answer = resolve; }); } });
    const app = new AbortController();
    const pick = host.pick(REF, "Cinema", { folder: true, accept: [] }, app.signal);
    const choose = await vi.waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>("[data-testid=app-files-choose]");
      if (!button || button.disabled) throw new Error("not working yet");
      return button;
    });
    choose.click();
    expect(opened).toBe(1);
    app.abort();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(document.querySelector("[data-testid=app-files-sheet]"), "the sheet goes with its app").toBeNull();
    // The app opened again asks while the browser's picker is still up.
    const again = new AbortController();
    await expect(host.pick(REF, "Cinema", { folder: true, accept: [] }, again.signal)).rejects.toThrow(/^too-fast: /);
    answer(picked(1));
    await expect(pick).rejects.toThrow(/^cancelled: /);
    expect(await host.list(REF, "Cinema", undefined, false)).toEqual([]);
  });
});
