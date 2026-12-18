import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterAll, describe, expect, it } from "vitest";
import { MAX_OPEN_CALLS, serve, type Host } from "../src/host";
// covers: headless.daemon

const root = mkdtempSync(join(tmpdir(), "gh-cap-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A daemon whose one chat never goes live: every `chat.wait` on it waits on the hub's state. */
async function served(name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { mode: 0o700 });
  const listeners = new Set<() => void>();
  // Resolved by the registration that brings the hub to `count` listeners, so no step waits on time.
  const reaching: { count: number; resolve: () => void }[] = [];
  const listening = (count: number) => new Promise<void>((resolve) => {
    if (listeners.size >= count) resolve();
    else reaching.push({ count, resolve });
  });
  const state = { links: [{ id: "c49", name: "Bia" }], groups: [] };
  const hub = {
    lastSeq: 0,
    replay: () => [],
    onEvent: () => () => {},
    onState: (listener: () => void) => {
      listeners.add(listener);
      for (const r of reaching.splice(0)) if (listeners.size >= r.count) r.resolve(); else reaching.push(r);
      return () => listeners.delete(listener);
    },
  };
  const node = { getState: () => state, chatView: (id: string) => state.links.find((l) => l.id === id), resumeTurns: { now: () => {} } };
  const host = { ctx: { mode: "daemon", runtime: { paths: { dir, socket: join(dir, "daemon.sock") }, server: { node } }, hub } } as unknown as Host;
  const s = await serve(host);
  return { ...s, listeners, listening, path: join(dir, "daemon.sock") };
}

type Answer = { id?: number; result?: unknown; error?: { code: string; message: string } };

/**
 * A client that writes `count` chat.wait calls at once and keeps every answer by id. `answered(n)` resolves once `n`
 * answers are in; an answer to one of the first `waiting` calls (which must stay open) rejects it at once.
 */
function waiter(path: string, count: number, waiting: number) {
  const client = connect(path);
  const answers = new Map<number, Answer>();
  const pending: { count: number; resolve: () => void; reject: (error: Error) => void }[] = [];
  createInterface({ input: client }).on("line", (line) => {
    const message = JSON.parse(line) as Answer;
    if (typeof message.id !== "number") return;
    answers.set(message.id, message);
    const early = message.id <= waiting ? new Error(`call ${message.id} answered while it should wait: ${line}`) : null;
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
  const lines = Array.from({ length: count }, (_, i) => JSON.stringify({ id: i + 1, method: "chat.wait", params: { chat: "c49", until: "live", timeout: 86_400 } }) + "\n");
  client.write(lines.join(""));
  return { client, answers, answered };
}

describe.skipIf(process.platform === "win32")("a connection's open calls", () => {
  it(`are ${MAX_OPEN_CALLS} at most: the next is refused busy, and another connection still waits`, async () => {
    const s = await served("capped");
    try {
      const first = waiter(s.path, MAX_OPEN_CALLS + 5, MAX_OPEN_CALLS);
      await Promise.all([first.answered(5), s.listening(MAX_OPEN_CALLS)]);
      expect(s.listeners.size).toBe(MAX_OPEN_CALLS);
      expect([...first.answers.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5].map((n) => MAX_OPEN_CALLS + n));
      for (let id = MAX_OPEN_CALLS + 1; id <= MAX_OPEN_CALLS + 5; id++) expect(first.answers.get(id)?.error?.code).toBe("busy");
      const second = waiter(s.path, 1, 1);
      await s.listening(MAX_OPEN_CALLS + 1);
      expect(second.answers.size).toBe(0);
      first.client.destroy();
      second.client.destroy();
    } finally { await s.close(); }
  });
});
