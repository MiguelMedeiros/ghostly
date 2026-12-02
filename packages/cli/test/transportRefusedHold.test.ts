// covers: headless.chat
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { callApi, type ApiContext } from "../src/api";
import { chatViewOf, groupViewOf } from "./support/chatView";
import { home } from "./support/cli";

/**
 * `chat transport iroh` (or hyperdht) on a chat held with `chat disconnect --hold`, while that transport's listener
 * cannot start (Iroh's relay out of reach): the engine takes the chat off DHT only on the way, keeps it off, puts the
 * transport chosen before back and refuses the choice, "Transport unavailable". The refusal skipped the hold's end:
 * holds.json kept it, and `chat show` said `heldUntil` (and DHT-only notices) on a chat live again, until its time ran
 * out. A fake engine here, as the real one answers: `listener` says what the native choice meets.
 */
function profile(name: string, listener: "starts" | "fails" | "refused-on-dht" | "relay-down") {
  const dir = home(name);
  const paths = { dir, name: "default", db: join(dir, "db"), files: join(dir, "files") };
  mkdirSync(paths.db, { recursive: true });
  mkdirSync(paths.files, { recursive: true });
  let links = [{
    id: "chat-1", label: "Alice", peerPubKeyZ32: "palice", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "stream",
    deliveryMode: "stream", availableTransports: ["webrtc/1", "iroh/1"], runnableTransports: ["webrtc/1", "iroh/1"], peerTransports: ["webrtc/1", "iroh/1"],
  }];
  const setMode = (mode: string) => { links = links.map((l) => ({ ...l, deliveryMode: mode })); };
  const node = {
    chatView: chatViewOf, groupView: groupViewOf,
    getState: () => ({ links, groups: [], settings: {} }),
    setDeliveryMode: async ({ mode }: { mode: string }) => { setMode(mode); },
    setChatTransport: async ({ transport }: { transport: string }) => {
      if (transport === "dht") return setMode("dht");
      if (listener === "refused-on-dht") throw new Error("Transport unavailable");
      setMode("stream");
      if (listener === "fails") throw new Error("Transport unavailable");
      if (listener === "relay-down") {
        // As the engine leaves it: off DHT only, on its other transports, the listener's error said.
        links = links.map((l) => ({ ...l, availableTransports: ["webrtc/1"], transportErrors: { "iroh/1": "Iroh relay unreachable" } }));
        throw new Error("Iroh relay unreachable");
      }
    },
  };
  const released: unknown[] = [];
  const hub = { onState: () => () => {}, emit: (type: string, _id: string, data: unknown) => { if (type === "chat.released") released.push(data); } };
  const ctx = { runtime: { paths, server: { node } }, hub, calls: { list: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  const holds = () => { try { return JSON.parse(readFileSync(join(dir, "holds.json"), "utf8")) as Record<string, unknown>; } catch { return {}; } };
  return { ctx, mode: () => links[0]!.deliveryMode, holds, released };
}

const show = async (ctx: ApiContext) => (await callApi(ctx, "chat.get", { chat: "Alice" })) as { deliveryMode: string; heldUntil: number | null };

it("a native choice refused once the chat left DHT only ends the hold, and chat show no longer reports it", async () => {
  const { ctx, mode, holds, released } = profile("transport-refused-left-dht", "fails");
  const { heldUntil } = (await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 })) as { heldUntil: number };
  expect(heldUntil).toBeGreaterThan(Date.now());
  expect(holds()).toHaveProperty("chat-1");

  await expect(callApi(ctx, "chat.transport", { chat: "Alice", transport: "iroh" })).rejects.toThrow("Transport unavailable");
  expect(mode(), "the engine took the chat off DHT only").toBe("stream");
  expect(await show(ctx)).toMatchObject({ deliveryMode: "stream", heldUntil: null });
  expect(holds()).toEqual({});
  expect(released).toEqual([{ chat: "chat-1", reason: "lifted" }]);
});

it("the same through the engine call (setChatTransport over the socket)", async () => {
  const { ctx, holds, released } = profile("transport-refused-left-dht-engine", "fails");
  await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 });
  await expect(callApi(ctx, "engine.call", { method: "setChatTransport", params: { linkId: "chat-1", transport: "iroh/1" } })).rejects.toThrow("Transport unavailable");
  expect((await show(ctx)).heldUntil).toBeNull();
  expect(holds()).toEqual({});
  expect(released).toEqual([{ chat: "chat-1", reason: "lifted" }]);
});

it("a choice refused with the chat still on DHT only keeps the hold: nothing changed", async () => {
  const { ctx, mode, holds, released } = profile("transport-refused-on-dht", "refused-on-dht");
  const { heldUntil } = (await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 })) as { heldUntil: number };
  await expect(callApi(ctx, "chat.transport", { chat: "Alice", transport: "iroh" })).rejects.toThrow("Transport unavailable");
  expect(mode()).toBe("dht");
  expect(await show(ctx)).toMatchObject({ deliveryMode: "dht", heldUntil });
  expect(holds()).toHaveProperty("chat-1");
  expect(released).toEqual([]);
});

it("Iroh chosen on DHT only with its relay out of reach is refused saying so, with the way out", async () => {
  const { ctx, mode, holds } = profile("transport-refused-relay-down", "relay-down");
  await callApi(ctx, "chat.transport", { chat: "Alice", transport: "dht" });
  // It answered `engine`, "Transport unavailable", with no next step (bug hunt, 2026-12-02).
  await expect(callApi(ctx, "chat.transport", { chat: "Alice", transport: "iroh" })).rejects.toMatchObject({
    code: "refused", details: { reason: "app-lacks", transport: "iroh/1" },
    message: expect.stringMatching(/^This app has no Iroh running \(Iroh relay unreachable\): check its relays \(.+\), or choose another \(webrtc\), or auto$/),
  });
  expect(mode()).toBe("stream");
  expect(holds()).toEqual({});
});

it("a choice taken during a hold ends it, as before", async () => {
  const { ctx, holds, released } = profile("transport-chosen-in-hold", "starts");
  await callApi(ctx, "chat.disconnect", { chat: "Alice", hold: 30 });
  expect(await callApi(ctx, "chat.transport", { chat: "Alice", transport: "iroh" })).toMatchObject({ deliveryMode: "stream" });
  expect((await show(ctx)).heldUntil).toBeNull();
  expect(holds()).toEqual({});
  expect(released).toEqual([{ chat: "chat-1", reason: "lifted" }]);
});
