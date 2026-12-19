import { describe, expect, it } from "vitest";
import { kept } from "../../lib/apps/kept";

// covers: apps.page

type Store = { key: string; fetchedAt?: number; apps: { ref: string }[] };

/** What the Apps page compares of a store, counting each store it is asked for. */
const compared: Store[] = [];
const withoutReadTime = (store: Store) => { compared.push(store); return { ...store, fetchedAt: store.fetchedAt !== undefined }; };
const storeKey = (store: Store) => store.key;
const read = (at: number, refs = ["a", "b"]): Store[] =>
  ["one", "two"].map((key) => ({ key, fetchedAt: at, apps: refs.map((ref) => ({ ref })) }));

/**
 * Each store reload compares the stores read with the ones held: the held ones were read (and turned into JSON) by the
 * reload before, so only the new ones are turned into JSON again, not every held store's listings each time.
 */
describe("kept reads each item once", () => {
  it("a reload that changed nothing turns only the stores read into JSON, not the held ones again", () => {
    let held = kept(null, read(1), storeKey, withoutReadTime);
    held = kept(held, read(2), storeKey, withoutReadTime);
    compared.length = 0;
    const next = read(3);
    expect(kept(held, next, storeKey, withoutReadTime)).toBe(held);
    expect(compared).toEqual(next);
  });

  it("a store whose listings changed is drawn anew, and the reload after compares it by what was read", () => {
    const first = kept(null, read(1), storeKey, withoutReadTime);
    const changed = read(2, ["a", "b", "c"]);
    const held = kept(first, changed, storeKey, withoutReadTime);
    expect(held).toEqual(changed);
    expect(held[0]).toBe(changed[0]);
    compared.length = 0;
    const next = read(3, ["a", "b", "c"]);
    expect(kept(held, next, storeKey, withoutReadTime)).toBe(held);
    expect(compared).toEqual(next);
  });

  it("a store read again with the very lists held (the engine in the page hands them back as it holds them) turns none of them into JSON", () => {
    let jsons = 0;
    const apps = Array.from({ length: 3 }, (_, i) => ({ ref: `app-${i}`, toJSON() { jsons++; return { ref: `app-${i}` }; } }));
    const removed: { ref: string }[] = [];
    const same = (store: Store & { removed: unknown[] }) => ({ ...store, fetchedAt: store.fetchedAt !== undefined });
    const read = (at: number) => [{ key: "one", fetchedAt: at, apps, removed }];
    let held = kept(null, read(1), storeKey, same);
    held = kept(held, read(2), storeKey, same);
    jsons = 0;
    expect(kept(held, read(3), storeKey, same)).toBe(held);
    expect(kept(held, read(4), storeKey, same)).toBe(held);
    expect(jsons).toBe(0);

    // Lists read anew are still compared by what they hold: the same listings keep the store held, one more draws it anew.
    expect(kept(held, [{ key: "one", fetchedAt: 5, apps: [...apps], removed: [] }], storeKey, same)).toBe(held);
    const more = [{ key: "one", fetchedAt: 6, apps: [...apps, { ref: "app-3", toJSON: () => ({ ref: "app-3" }) }], removed }];
    expect(kept(held, more, storeKey, same)[0]).toBe(more[0]);
    // A field that comes or goes is a change too.
    const named = [{ key: "one", fetchedAt: 7, apps, removed, name: "Store" }];
    expect(kept(held, named, storeKey, same)[0]).toBe(named[0]);
  });

  it("items that are not objects are still compared by value", () => {
    expect(kept(["a", "b"], ["a", "b"], (item) => item)).toEqual(["a", "b"]);
    const held = ["a", "b"];
    expect(kept(held, ["a", "b"], (item) => item)).toBe(held);
  });
});
