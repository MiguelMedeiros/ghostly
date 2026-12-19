const whole = (item: unknown) => item;

/**
 * What of each item is compared, by the `same` it was read with: the list held was read as `next` the last time (or
 * compared once), so a reload asks `same` only of what it read, not of the held list again. The items are never changed
 * in place: a list read again is new objects.
 */
const seen = new WeakMap<(item: never) => unknown, WeakMap<object, unknown>>();

function seenOf<T>(item: T, same: (item: T) => unknown): unknown {
  if (typeof item !== "object" || item === null) return same(item);
  let byItem = seen.get(same);
  if (!byItem) seen.set(same, byItem = new WeakMap());
  if (!byItem.has(item)) byItem.set(item, same(item));
  return byItem.get(item);
}

/** A value's JSON, turned into JSON once per object (4 stores of 4,096 listings: 34 ms a reload when it was not). */
const json = new WeakMap<object, string>();

function jsonOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return JSON.stringify(value);
  let text = json.get(value);
  if (text === undefined) json.set(value, text = JSON.stringify(value));
  return text;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;

/**
 * Whether two items read the same, field by field: a field that is the very value held (a store's listings, which the
 * engine in the page hands back as it holds them while its index is the same) is the same without being turned into
 * JSON. Each store reload turned every listing of every store into JSON again: 4 stores of 4,096 listings took ~47 ms
 * of the page's thread, 10 of them ~140 ms. Fields left undefined are none, as in JSON.
 */
function readsSame(a: unknown, b: unknown): boolean {
  if (!isRecord(a) || !isRecord(b)) return Object.is(a, b) || jsonOf(a) === jsonOf(b);
  const fields = (r: Record<string, unknown>) => Object.keys(r).filter((k) => r[k] !== undefined);
  const mine = fields(a);
  if (mine.length !== fields(b).length) return false;
  return mine.every((k) => Object.is(a[k], b[k]) || (b[k] !== undefined && jsonOf(a[k]) === jsonOf(b[k])));
}

/**
 * `next` with each item that reads as before (the same `key`, the same JSON) kept as the object held, and the list held
 * when every item is. A list read again that changed nothing then draws nothing again, and one item that changed draws
 * only itself: the installed apps (each Apps page visit, in every tab, reads them again) and the stores the update check
 * and each Refresh read again. `same` gives what is compared of an item (the whole item by default), to leave out a
 * field nothing draws.
 */
export function kept<T>(held: readonly T[] | null, next: readonly T[], key: (item: T) => string,
  same: (item: T) => unknown = whole): readonly T[] {
  if (!held) return next;
  const before = new Map(held.map((item) => [key(item), item]));
  let unchanged = held.length === next.length;
  const out = next.map((item, i) => {
    const old = before.get(key(item));
    const view = old !== undefined && readsSame(seenOf(old, same), seenOf(item, same)) ? old : item;
    if (view !== held[i]) unchanged = false;
    return view;
  });
  return unchanged ? held : out;
}
