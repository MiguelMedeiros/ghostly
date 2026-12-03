// covers: storage.indexeddb, groups.create, groups.community.create
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EngineServer } from "../src/engine/server";
import { db } from "../src/engine/db";
import { STORES, transact } from "../src/shared/idb";

/**
 * A start read every group's record twice: once for the ids whose histories it settles, then again to load the
 * groups. Each read takes every record whole (its membership chain too) and opens it, which on an encrypted profile is
 * a decryption per record. The records are read once, the histories are still settled first, and every private group
 * and community loads as before.
 */
const fixture = { publish: async () => {}, resolve: async () => null, describe: () => ({ protocol: "fixture", relays: [] }) };
const servers: EngineServer[] = [];

async function start() {
  const server = new EngineServer({ automaticWallets: false, transport: fixture });
  servers.push(server);
  await server.ready;
  return server.node;
}
async function stop() { for (const server of servers.splice(0)) await server.node.shutdown(); }

beforeEach(async () => {
  await db.putSettings({ online: false, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: true });
  await transact([STORES.links, STORES.messages, STORES.groups], (s) => { for (const n of [STORES.links, STORES.messages, STORES.groups]) s[n].clear(); });
});
afterEach(async () => {
  await stop();
  vi.restoreAllMocks();
});

it("a start reads every group's record once, settles each history before the groups load, and loads every group", async () => {
  const first = await start();
  const ids: string[] = [];
  for (const profile of ["mesh", "mesh", "community"] as const) {
    const { groupId } = await first.createGroup({ name: `Plaza ${profile} ${ids.length}`, profile });
    ids.push(groupId);
  }
  await stop();
  // A row a member's clock put ahead of this one, stored before rows were placed where they arrived.
  const ahead = Date.now() + 60 * 60_000;
  for (const id of ids) await db.putMessage({ linkId: `group:${id}`, id: "ana:1", text: "from the future", sender: "peer", member: "ana", timestamp: ahead, via: "datalink" });

  const reads = vi.spyOn(db, "getGroups");
  const pages = vi.spyOn(db, "getMessagePage");
  const node = await start();
  expect(reads).toHaveBeenCalledTimes(1);
  // Each history is settled (its newest row read) before its group loads (its boot window read).
  for (const id of ids) {
    const calls = pages.mock.calls.map(([linkId, opts], at) => ({ linkId, limit: opts?.limit, at: pages.mock.invocationCallOrder[at] })).filter((c) => c.linkId === `group:${id}`);
    const settle = calls.find((c) => c.limit === 1), load = calls.find((c) => c.limit !== 1);
    expect(settle && load && settle.at < load.at).toBe(true);
  }
  reads.mockRestore();
  pages.mockRestore();

  for (const id of ids) {
    const row = await db.getMessage(`group:${id}`, "ana:1");
    expect(row?.sentAt).toBe(ahead);
    expect(row!.timestamp).toBeLessThanOrEqual(Date.now());
  }
  const state = node.getState();
  expect(state.groups.map((group) => group.id).sort()).toEqual([...ids].sort());
  expect(state.groups.map((group) => group.name).sort()).toEqual(["Plaza community 2", "Plaza mesh 0", "Plaza mesh 1"]);
}, 60_000);
