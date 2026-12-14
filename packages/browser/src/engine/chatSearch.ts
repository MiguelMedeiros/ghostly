import { foldText } from "../shared/fold";
import { isHiddenPlsEscrowProtocolMessage } from "../shared/plsEscrowFilter";
import { isSystemLine } from "../shared/systemLines";
import type { StoredMessage } from "../shared/types";
import { messageMatchesSearch, normalizeSearchQuery, type MessageSearchCursor, type StoragePort } from "./storagePort";

/**
 * How long the chats' folded texts or search results stay after the last search: a search asks again at each letter
 * typed, and each chat is read once per query while the search lasts. Then they go: the extension's engine runs with no
 * page open, and would keep search state for good after one search.
 */
export const SEARCH_KEPT_MS = 60_000;

/** Bounded rows inspected per `StoragePort.searchMessages` cursor step on backends without full-text indexes. */
const SEARCH_PAGE_SCAN = 512;

/**
 * Formatting's marks, which a bubble does not show, and a `[label](link)`'s brackets and link: "*hello* world" reads
 * "hello world". The pages parse a text to read it as it shows (apps/ui lib/chatSearch `searchText`); the engine has
 * no parser, so it leaves every such mark out of both the text and the query. That finds what the pages find (but by
 * a query of marks alone) and a little more ("*hello*" finds "hello"). A link is still found by its address.
 */
const MARKS = /[*_~|`[\]]/g;
const LINK = /\]\([^)\s]*\)/g;
const loose = (folded: string) => folded.replace(MARKS, "");

/**
 * What a message offers the chat list's search, folded and loose: a file's name, a text's words; nothing for a payment,
 * a line the pages draw as the app's own (a joined line, a refused payment's: `isSystemLine`) or an escrow protocol
 * line the chat hides, which their search leaves out too.
 */
function searchTexts(message: StoredMessage): string[] {
  if (message.paymentId || isSystemLine(message) || isHiddenPlsEscrowProtocolMessage(message)) return [];
  if (message.file) return [loose(foldText(message.file.name))];
  if (!message.text) return [];
  const folded = foldText(message.text);
  const shown = loose(folded.replace(LINK, "]"));
  const withLinks = loose(folded);
  return shown === withLinks ? [shown] : [shown, withLinks];
}

/** A chat's texts as kept by the legacy callback path: by message, and the messages changed since. */
interface Kept { texts: Promise<Map<string, string[]>>; changed: Set<string> }

/**
 * Where a query was found in a chat: its newest message that holds it, and the store's own cursor to go on from just
 * past it (none when nothing older is left).
 */
interface Hit { message: StoredMessage; after?: MessageSearchCursor }

/**
 * Per-chat bounded search cache when backed by `StoragePort.searchMessages`: per query, where it was found, or null for
 * nowhere. The newest `SEARCH_QUERIES_KEPT` queries only.
 */
interface CachedScope { version: number; results: Map<string, Promise<Hit | null>> }

/** Queries kept per chat while a search lasts: each letter typed is one, and each is held against the next ones. */
const SEARCH_QUERIES_KEPT = 16;

/** Whether cursor `a` is older than `b` in the store's search order (`timestamp`, then `id`, newest first). */
const olderThan = (a: MessageSearchCursor, b: MessageSearchCursor) => a.timestamp < b.timestamp || (a.timestamp === b.timestamp && a.id < b.id);

export type SearchPortSource = Pick<StoragePort, "searchMessages">;

/**
 * The chat list's search over the chats' histories, in the engine (`chatsFound`): a page that holds a chat's newest
 * page only (the extension's) finds it by an older message too, without being sent its whole history.
 *
 * When constructed with a `StoragePort`, delegates directly to `storage.searchMessages(...)` in bounded cursor slices
 * (stopping at the first hit per chat, or querying FTS5 directly on SQLite runtimes) without loading full chat
 * histories into memory. Also accepts `(read, readRows)` callbacks for standalone unit tests.
 */
export class ChatTextSearch {
  private readonly storage?: SearchPortSource;
  private readonly read?: (linkId: string) => Promise<StoredMessage[]>;
  private readonly readRows?: (linkId: string, ids: readonly string[]) => Promise<(StoredMessage | undefined)[]>;
  /** Legacy callback mode: per chat, its messages' texts folded. */
  private readonly texts = new Map<string, Kept>();
  /** `StoragePort` mode: per chat, cached query results at its current `version`. */
  private readonly scopes = new Map<string, CachedScope>();
  private readonly versions = new Map<string, number>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(storage: SearchPortSource);
  constructor(
    read: (linkId: string) => Promise<StoredMessage[]>,
    readRows: (linkId: string, ids: readonly string[]) => Promise<(StoredMessage | undefined)[]>,
  );
  constructor(
    source: SearchPortSource | ((linkId: string) => Promise<StoredMessage[]>),
    readRows?: (linkId: string, ids: readonly string[]) => Promise<(StoredMessage | undefined)[]>,
  ) {
    if (typeof source === "function") {
      this.read = source;
      this.readRows = readRows;
    } else {
      this.storage = source;
    }
  }

  /** The chats among `linkIds` with a message whose text holds `query` (folded as `foldText` does, marks out), in that order. */
  async found(linkIds: readonly string[], query: string): Promise<string[]> {
    const q = normalizeSearchQuery(query);
    if (!q) return [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.texts.clear();
      this.scopes.clear();
      this.versions.clear();
    }, SEARCH_KEPT_MS);
    // It keeps no process up (the CLI's).
    (this.timer as { unref?: () => void }).unref?.();
    if (this.storage) {
      const hits = await Promise.all(linkIds.map((linkId) => this.matchesScope(linkId, query, q)));
      return linkIds.filter((_, i) => hits[i]);
    }
    const found = (texts: Map<string, string[]>) => {
      for (const one of texts.values()) if (one.some((text) => text.includes(q))) return true;
      return false;
    };
    const hits = await Promise.all(linkIds.map(async (linkId) => found(await this.textsOf(linkId))));
    return linkIds.filter((_, i) => hits[i]);
  }

  /**
   * These rows of a chat changed (added, edited or deleted): they are read again at the next search. One that changed
   * while the chat's history was still being read is read again after it, whatever that read found.
   */
  changed(linkId: string, ids: readonly string[]): void {
    if (this.storage) {
      this.bumpVersion(linkId);
      return;
    }
    const kept = this.texts.get(linkId);
    if (kept) for (const id of ids) kept.changed.add(id);
  }

  /**
   * A chat deleted: its texts go. The same invite joined again is a chat of the same id, and only the rows it changes
   * are read again: it was found by the deleted chat's words for as long as a search went on.
   */
  forget(linkId: string): void {
    if (this.storage) {
      this.bumpVersion(linkId);
      return;
    }
    this.texts.delete(linkId);
  }

  private bumpVersion(linkId: string): void {
    this.versions.set(linkId, (this.versions.get(linkId) ?? 0) + 1);
    this.scopes.delete(linkId);
  }

  private matchesScope(linkId: string, rawQuery: string, normalizedQuery: string): Promise<boolean> {
    return this.newestMatch(linkId, rawQuery, normalizedQuery).then((found) => found !== null);
  }

  private newestMatch(linkId: string, rawQuery: string, normalizedQuery: string): Promise<Hit | null> {
    const version = this.versions.get(linkId) ?? 0;
    let scope = this.scopes.get(linkId);
    if (!scope || scope.version !== version) {
      scope = { version, results: new Map() };
      this.scopes.set(linkId, scope);
    }
    const existing = scope.results.get(normalizedQuery);
    if (existing) return existing;
    // Each letter typed is a new query, and a message that holds it holds each shorter one it holds. A shorter one that
    // found nothing in the chat (since it last changed) means this one finds nothing there either: the chat is not read
    // again, and a read still running for it is waited for, not run a second time beside it. One that was found has
    // nothing newer than where it was found: this one starts there, on the store's own cursor (a row with no usable
    // time is kept at another one). A long chat was read whole at every letter (~6.5 s for 100,000 rows in IDB), and
    // again down to a shorter word found far back.
    const shorter = [...scope.results].filter(([query]) => normalizedQuery.includes(query)).map(([, found]) => found);
    const targetScope = scope;
    const run = (async (): Promise<Hit | null> => {
      let from: Hit | undefined;
      for (const found of shorter) {
        const hit = await found.catch(() => undefined);
        if (hit === null) return null;
        if (!hit || (from && (!from.after || (hit.after && !olderThan(hit.after, from.after))))) continue;
        from = hit;
      }
      if (from && messageMatchesSearch(from.message, normalizedQuery)) return from;
      if (from && !from.after) return null;
      let cursor = from?.after;
      for (;;) {
        const page = await this.storage!.searchMessages(rawQuery, {
          linkId,
          limit: 1,
          maxScan: SEARCH_PAGE_SCAN,
          ...(cursor && { cursor }),
        });
        if (page.messages.length > 0) return { message: page.messages[0]!, ...(page.nextCursor && { after: page.nextCursor }) };
        if (!page.nextCursor) return null;
        cursor = page.nextCursor;
      }
    })();
    if (targetScope.results.size >= SEARCH_QUERIES_KEPT) targetScope.results.delete(targetScope.results.keys().next().value!);
    targetScope.results.set(normalizedQuery, run);
    run.then(
      () => {
        if ((this.versions.get(linkId) ?? 0) !== version && this.scopes.get(linkId) === targetScope) {
          this.scopes.delete(linkId);
        }
      },
      () => {
        if (targetScope.results.get(normalizedQuery) === run) targetScope.results.delete(normalizedQuery);
      },
    );
    return run;
  }

  private textsOf(linkId: string): Promise<Map<string, string[]>> {
    let kept = this.texts.get(linkId);
    if (!kept) {
      const texts = this.read!(linkId).then((messages) => new Map(messages.map((message) => [message.id, searchTexts(message)])));
      kept = { texts, changed: new Set() };
      this.texts.set(linkId, kept);
    } else if (kept.changed.size) {
      const ids = [...kept.changed];
      kept.changed.clear();
      kept.texts = kept.texts.then(async (texts) => {
        const rows = await this.readRows!(linkId, ids);
        ids.forEach((id, i) => { const row = rows[i]; if (row) texts.set(id, searchTexts(row)); else texts.delete(id); });
        return texts;
      });
    } else return kept.texts;
    const { texts } = kept;
    // A read that failed is not kept: the next search reads the whole chat again.
    texts.catch(() => { if (this.texts.get(linkId)?.texts === texts) this.texts.delete(linkId); });
    return texts;
  }
}
