import type { StoragePort } from "./storagePort";
import type { StoredMessage } from "../shared/types";

/**
 * The rows of a private group's history that an edge that opens hears again from (`GroupOps.resendGroupReactions`,
 * `GroupEdits.resend`): those with a reaction of mine, my edited ones, and my "You joined" lines (`lastJoined`).
 */
export const edgeOpenRow = (m: StoredMessage): boolean => !!m.reactions?.me || (m.event === "joined" && !m.member) || (m.sender === "me" && !!m.edit);

/** A row as it is kept: a copy, so a caller that changes its object after the write does not change it, with no frame (neither reader uses it). */
const keptRow = (m: StoredMessage): StoredMessage => {
  const row = { ...m };
  delete row.frame;
  return row;
};

/**
 * The engine's store writes a group's rows go through: each one keeps what is kept of them (`EdgeOpenRows`) as it is.
 * `deleteGroup` (Leave, a removal, a forgotten group) takes the whole history, named by the bare group id.
 */
const WRITES = new Set<PropertyKey>(["addMessage", "putMessage", "patchMessage", "patchMessages", "deleteMessage", "deleteLink", "deleteGroup"]);

/**
 * Per private group, its rows an edge that opens hears again from, taken from a read of its whole history and kept as
 * each write of the engine's store changes them (`watch`). Edges that open one after another (members coming online
 * over the day, a phone back from the background, a flapping edge) each read the whole history again: ~1 s of the web
 * app's page at 20,000 rows. What a write meanwhile may have missed is not kept: the next one reads again. Only in
 * memory: a new run reads the history once.
 */
export class EdgeOpenRows {
  private readonly kept = new Map<string, Map<string, StoredMessage>>();
  private readonly reads = new Map<string, Promise<StoredMessage[]>>();
  /** Per chat: a count each write's start and end moves on, and the writes under way. */
  private readonly turns = new Map<string, number>();
  private readonly writing = new Map<string, number>();

  constructor(private readonly read: (chat: string) => Promise<StoredMessage[]>) {}

  /**
   * The whole history of `chat`: callers of the moment share one read (the edges that open together, a member back in
   * a group of 8 opening 7). A write to the chat meanwhile makes the callers after it read again. Each read that no
   * write overlapped renews what is kept for `rows`.
   */
  history(chat: string): Promise<StoredMessage[]> {
    const running = this.reads.get(chat);
    if (running) return running;
    const turn = this.turns.get(chat) ?? 0;
    const read: Promise<StoredMessage[]> = this.read(chat).then(all => {
      if ((this.turns.get(chat) ?? 0) === turn && !this.writing.get(chat)) this.kept.set(chat, new Map(all.filter(edgeOpenRow).map(m => [m.id, keptRow(m)])));
      return all;
    }).finally(() => { if (this.reads.get(chat) === read) this.reads.delete(chat); });
    this.reads.set(chat, read);
    return read;
  }

  /** The rows of `chat` an edge that opens hears again from (`edgeOpenRow`): the history is read only when none are kept. */
  async rows(chat: string): Promise<StoredMessage[]> {
    const kept = this.kept.get(chat);
    return kept ? [...kept.values()] : (await this.history(chat)).filter(edgeOpenRow);
  }

  /**
   * `port`, with what is kept of a group's rows following its writes. Each method calls the one `port` has at the
   * time, so a port's method replaced later (a test's spy) is the one that runs.
   */
  watch(port: StoragePort): StoragePort {
    const watched: Record<PropertyKey, unknown> = {};
    for (let of: object | null = port; of && of !== Object.prototype; of = Object.getPrototypeOf(of)) {
      for (const key of Reflect.ownKeys(of)) {
        if (key === "constructor" || key in watched || typeof Reflect.get(port, key) !== "function") continue;
        const call = (...args: unknown[]) => (Reflect.get(port, key) as (...a: unknown[]) => unknown).apply(port, args);
        watched[key] = !WRITES.has(key) ? call : (...args: unknown[]) => {
          const chat = key === "addMessage" || key === "putMessage" ? (args[0] as StoredMessage | undefined)?.linkId
            : key === "deleteGroup" ? `group:${String(args[0])}` : args[0];
          if (typeof chat !== "string" || !chat.startsWith("group:")) return call(...args);
          return this.wrote(chat, () => call(...args) as Promise<unknown>, out => {
            if (key === "deleteLink" || key === "deleteGroup") this.kept.delete(chat);
            else if (key === "deleteMessage") this.kept.get(chat)?.delete(args[1] as string);
            else if (key === "patchMessages") for (const m of out as StoredMessage[]) this.put(chat, m);
            else if (key === "patchMessage") { if (out) this.put(chat, out as StoredMessage); }
            // `addMessage` writes nothing over a row that is there.
            else if (key === "putMessage" || out === true) this.put(chat, args[0] as StoredMessage);
          });
        };
      }
    }
    return watched as unknown as StoragePort;
  }

  private async wrote<T>(chat: string, write: () => Promise<T>, done: (out: T) => void): Promise<T> {
    this.turns.set(chat, (this.turns.get(chat) ?? 0) + 1);
    this.writing.set(chat, (this.writing.get(chat) ?? 0) + 1);
    // A read started before it may miss it: the callers from now on read again.
    this.reads.delete(chat);
    try {
      const out = await write();
      done(out);
      return out;
    } catch (error) {
      this.kept.delete(chat);
      throw error;
    } finally {
      this.turns.set(chat, this.turns.get(chat)! + 1);
      const left = this.writing.get(chat)! - 1;
      if (left) this.writing.set(chat, left); else this.writing.delete(chat);
    }
  }

  private put(chat: string, row: StoredMessage): void {
    const kept = this.kept.get(chat);
    if (!kept) return;
    kept.delete(row.id);
    if (edgeOpenRow(row)) kept.set(row.id, keptRow(row));
  }
}
