// covers: headless.events
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { GhostlyNode } from "@ghostly/browser/engine/node";
import type { LinkView } from "@ghostly/browser/shared/types";
import { announceJoins } from "../src/announce";
import { EventHub } from "../src/events";
import { openPersistentIndexedDb } from "../src/runtime/storage";

/**
 * A chat whose join line is never said (no name yet, or its contact's joined notice never came) is checked each time it
 * goes live. Each check built every chat's and group's view (30-80 ms at 2,000 chats), and every chat goes live at a
 * daemon's start: N chats, N whole builds. The chat's own view is enough.
 */
it("reads the live chat's view alone, not every chat's, and still says the join once", { timeout: 20_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-announce-builds-"));
  await openPersistentIndexedDb(join(dir, "db"));
  const hub = new EventHub(join(dir, "events.jsonl"), () => 1000, "announce-builds");
  await hub.open();
  const links = [
    // Paired, its contact's joined notice never came: never said on going live.
    ...Array.from({ length: 20 }, (_, i) => ({ id: `paired${i}`, profile: { name: `P${i}` }, pairingProgress: { role: "inviter" } })),
    // No name yet: never said until it has one.
    { id: "nameless", pairingProgress: { role: "joiner" } },
    { id: "joiner", profile: { name: "Ana" }, pairingProgress: { role: "joiner" } },
  ] as unknown as LinkView[];
  const sent: string[] = [];
  const node = {
    getState: vi.fn(() => ({ settings: { nick: "Bot" }, links, groups: [] })),
    chatView: vi.fn((id: string) => links.find((link) => link.id === id)),
    getSettings: () => ({ nick: "Bot" }),
    sendMessage: vi.fn(async ({ linkId }: { linkId: string }) => { sent.push(linkId); }),
  };
  announceJoins(hub, node as unknown as GhostlyNode);

  let n = 0;
  const live = (chat: string) => hub.emit("chat.connection", `chat.connection:${++n}`, { chat, live: true });
  // Two passes: a daemon's start, then a reconnect.
  for (let pass = 0; pass < 2; pass++) for (let i = 0; i < 20; i++) live(`paired${i}`);
  live("nameless");
  live("nameless");
  expect(node.getState).not.toHaveBeenCalled();
  expect(node.chatView).toHaveBeenCalledTimes(42);
  expect(sent).toEqual([]);

  // The joiner's first live pairing says it, once.
  live("joiner");
  live("joiner");
  // A name arrives later: its next live check says it.
  (links[20] as { profile?: unknown }).profile = { name: "Bo" };
  live("nameless");
  live("nameless");
  // The other side says it when its contact's notice arrives.
  hub.emit("chat.joined", "chat.joined:1", { chat: "paired0" });
  hub.emit("chat.joined", "chat.joined:2", { chat: "paired0" });
  await Promise.resolve();
  expect(sent).toEqual(["joiner", "nameless", "paired0"]);
  expect(node.getState).not.toHaveBeenCalled();
});
