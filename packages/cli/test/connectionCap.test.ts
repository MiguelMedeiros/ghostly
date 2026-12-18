import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_OPEN_CALLS, serve, type Host } from "../src/host";
// covers: headless.daemon

const root = mkdtempSync(join(tmpdir(), "gh-cap-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Link = { id: string; name: string; peerParticipationKey?: string };
type State = { links: Link[]; groups: never[] };

/**
 * A daemon whose chats never go live: every `chat.wait` on them waits on the hub's state. `pair` gives c50 its contact's
 * key and pushes the state, which answers a `--until paired` wait on c50 and no other.
 */
async function served(name: string) {
  const dir = mkdtempSync(join(root, `${name}-`));
  chmodSync(dir, 0o700);
  const listeners = new Set<(state: State) => void>();
  // Resolved by the registration that brings the hub to `count` listeners, so no step waits on time.
  const reaching: { count: number; resolve: () => void }[] = [];
  const listening = (count: number) => new Promise<void>((resolve) => {
    if (listeners.size >= count) resolve();
    else reaching.push({ count, resolve });
  });
  const state: State = { links: [{ id: "c49", name: "Bia" }, { id: "c50", name: "Caio" }], groups: [] };
  const hub = {
    lastSeq: 0,
    replay: () => [],
    onEvent: () => () => {},
    onState: (listener: (state: State) => void) => {
      listeners.add(listener);
      for (const r of reaching.splice(0)) if (listeners.size >= r.count) r.resolve(); else reaching.push(r);
      return () => listeners.delete(listener);
    },
  };
  const pair = () => {
    state.links[1] = { ...state.links[1]!, peerParticipationKey: "k50" };
    for (const listener of [...listeners]) listener(state);
  };
  const node = { getState: () => state, chatView: (id: string) => state.links.find((l) => l.id === id), resumeTurns: { now: () => {} } };
  const host = { ctx: { mode: "daemon", runtime: { paths: { dir, socket: join(dir, "daemon.sock") }, server: { node } }, hub } } as unknown as Host;
  const s = await serve(host);
  return { ...s, listeners, listening, pair, path: join(dir, "daemon.sock") };
}

type Answer = { id?: number; result?: unknown; error?: { code: string; message: string } };

const wait = (id: number, chat = "c49", until = "live") => JSON.stringify({ id, method: "chat.wait", params: { chat, until, timeout: 86_400 } }) + "\n";

/**
 * A client that writes `lines` at once and keeps every answer by id. `answered(n)` resolves once `n` answers are in; an
 * answer to a call that must stay open (`stays`) rejects it at once.
 */
function waiter(path: string, lines: string[], stays: (id: number) => boolean) {
  const client = connect(path);
  const answers = new Map<number, Answer>();
  const pending: { count: number; resolve: () => void; reject: (error: Error) => void }[] = [];
  createInterface({ input: client }).on("line", (line) => {
    const message = JSON.parse(line) as Answer;
    if (typeof message.id !== "number") return;
    answers.set(message.id, message);
    const early = stays(message.id) ? new Error(`call ${message.id} answered while it should wait: ${line}`) : null;
    for (const p of pending.splice(0)) {
      if (early) p.reject(early);
      else if (answers.size >= p.count) p.resolve();
      else pending.push(p);
    }
  });
  const answered = (n: number) => new Promise<void>((resolve, reject) => {
    if (answers.size >= n) resolve();
    else pending.push({ count: n, resolve, reject });
  });
  client.write(lines.join(""));
  return { client, answers, answered };
}

describe.skipIf(process.platform === "win32")("a connection's open calls", () => {
  it(`are ${MAX_OPEN_CALLS} at most: the next is refused busy until one answers, and another connection still waits`, async () => {
    const s = await served("capped");
    try {
      // Call 1 waits for c50 to be paired, calls 2 to MAX_OPEN_CALLS for c49 to go live; the 5 after them are refused.
      const lines = Array.from({ length: MAX_OPEN_CALLS + 5 }, (_, i) => i === 0 ? wait(1, "c50", "paired") : wait(i + 1));
      const later = MAX_OPEN_CALLS + 100;
      const first = waiter(s.path, lines, (id) => id > 1 && id <= MAX_OPEN_CALLS);
      await Promise.all([first.answered(5), s.listening(MAX_OPEN_CALLS)]);
      expect(s.listeners.size).toBe(MAX_OPEN_CALLS);
      expect([...first.answers.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5].map((n) => MAX_OPEN_CALLS + n));
      for (let id = MAX_OPEN_CALLS + 1; id <= MAX_OPEN_CALLS + 5; id++) expect(first.answers.get(id)?.error?.code).toBe("busy");

      // Call 1 answers: its slot is free, and the next call on the same connection waits rather than being refused.
      s.pair();
      await first.answered(6);
      expect(first.answers.get(1)?.result).toMatchObject({ id: "c50" });
      expect(s.listeners.size).toBe(MAX_OPEN_CALLS - 1);
      const next = s.listening(MAX_OPEN_CALLS).then(() => "waits");
      first.client.write(wait(later));
      expect(await Promise.race([next, first.answered(7).then(() => JSON.stringify(first.answers.get(later)))])).toBe("waits");
      expect(first.answers.has(later)).toBe(false);

      const second = waiter(s.path, [wait(1)], () => true);
      await s.listening(MAX_OPEN_CALLS + 1);
      expect(second.answers.size).toBe(0);
      first.client.destroy();
      second.client.destroy();
    } finally { await s.close(); }
  });
});
