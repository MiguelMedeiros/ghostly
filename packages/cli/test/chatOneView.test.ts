// covers: headless.api, headless.chat
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import type { EngineState, LinkView, StoredLink, StoredPayment } from "@ghostly/browser/shared/types";
import { profilePaths } from "../src/profiles";
import { isolatedNetworkEnv } from "./support/network";

/*
 * A chat command on a chat named by its id answers with that chat's view alone (`node.chatView`), and `payment list
 * --chat` reads the engine's payments alone: each built every chat's and group's view for it. Their answers are the
 * ones the whole state gave, field by field and in the same order, on a real engine (a one-shot's and a daemon's):
 * chats nobody joined yet, paired ones, one on DHT only, one renamed; payments of the same millisecond.
 */
const root = mkdtempSync(join(tmpdir(), "ghostly-chat-one-view-"));
const env = { ...isolatedNetworkEnv(), GHOSTLY_WEBRTC: "0" };
const before: Record<string, string | undefined> = {};

beforeAll(() => { for (const [key, value] of Object.entries(env)) { before[key] = process.env[key]; process.env[key] = value; } });
afterAll(() => {
  for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(root, { recursive: true, force: true });
});

const paired = (id: string, fields: Partial<StoredLink> = {}): StoredLink => {
  const peer = createIdentity().pubKeyZ32;
  return { id, profile: "paired-chat/1", createdAt: Date.now(), seedB64: createIdentity().seedB64, encKeyB64: createIdentity().seedB64,
    peerPubKeyZ32: peer, participationSeed: createIdentity().seedB64, pairedPeerKey: peer, peerParticipationKey: createIdentity().pubKeyZ32, ...fields } as StoredLink;
};
const payment = (id: string, linkId: string, createdAt: number, fields: Partial<StoredPayment> = {}): StoredPayment =>
  ({ id, linkId, kind: "payment", direction: "out", amount: 21, unit: "sat", state: "done", createdAt, network: "testnet", token: "cashuSecret", ...fields }) as StoredPayment;

type EngineNode = {
  getState(): EngineState; chatView(id: string): LinkView | undefined;
  links: Map<string, unknown>; desk: { payments: Map<string, StoredPayment> };
};

describe.each(["one-shot", "daemon"] as const)("a chat named by its id, in a %s", (mode) => {
  it("answers as the whole state did", { timeout: 120_000 }, async () => {
    const paths = profilePaths(join(root, "home"), mode);
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    vi.resetModules();
    const { openHost } = await import("../src/host");
    const { callApi, findChat } = await import("../src/api");
    const { chatDetailsJson, chatJson } = await import("../src/views");
    const { paymentJson } = await import("../src/wallets");
    const { db } = await import("@ghostly/browser/engine/db");
    const host = await openHost(paths, mode, "test");
    try {
      const node = (host.ctx.runtime as unknown as { server: { node: EngineNode } }).server.node;
      const call = (method: string, params: Record<string, unknown>) => callApi(host.ctx, method, params);
      // Two invites nobody took yet, and three paired chats (one on DHT only, one with a label), as the store has them.
      const { chat: waiting } = await call("invite.create", { label: "Waiting" }) as { chat: string };
      const { chat: bare } = await call("invite.create", {}) as { chat: string };
      const rows = [paired("chat-ann", { label: "Ann", peerNick: "annie" } as Partial<StoredLink>), paired("chat-bob", { deliveryMode: "dht" } as Partial<StoredLink>), paired("chat-cy")];
      for (const stored of rows) {
        await db.putLink(stored);
        node.links.set(stored.id, { stored, myPubKeyZ32: "me", link: null, status: "online", dataLink: "closed",
          presence: { online: false, lastPacketAt: 0, services: null }, lastMessageAt: 0, peerAck: 0, lastSyncAt: 0,
          poll: { polling: false, nextAt: 0, interval: 0 }, files: { receivedBytes: 0, wireIds: new Set(), incoming: new Map() } });
      }
      const book = node.desk.payments;
      for (const p of [payment("p1", "chat-ann", 5), payment("p2", "chat-ann", 9, { kind: "request", direction: "in", state: "pending" }), payment("p3", "chat-ann", 9),
        payment("p4", "chat-bob", 7), payment("p5", "chat-ann", 1, { direction: "in" }), payment("p6", waiting, 3)]) book.set(p.id, p);
      const ids = [waiting, bare, "chat-ann", "chat-bob", "chat-cy"];
      // What the commands answered from the whole state (`findChat(state(ctx).links, id)`).
      const whole = (id: string) => findChat(node.getState().links, id);

      for (const id of ids) {
        expect(chatJson(node.chatView(id)!), id).toStrictEqual(chatJson(whole(id)));
        expect(chatDetailsJson(node.chatView(id)!), id).toStrictEqual(chatDetailsJson(whole(id)));
        expect(Object.keys(chatJson(node.chatView(id)!)), id).toEqual(Object.keys(chatJson(whole(id))));
      }
      for (const id of ids) {
        const renamed = await call("chat.rename", { chat: id, name: `Renamed ${id}` });
        expect(renamed, id).toStrictEqual(chatJson(whole(id)));
        expect(JSON.stringify(renamed), id).toBe(JSON.stringify(chatJson(whole(id))));
      }
      for (const id of ["chat-ann", "chat-cy"]) {
        expect(await call("chat.disconnect", { chat: id }), id).toStrictEqual(chatJson(whole(id)));
        expect(await call("chat.wait", { chat: id, until: "paired" }), id).toStrictEqual(chatJson(whole(id)));
      }
      // Each chat's payments, newest first, the two of the same millisecond as the whole state ordered them.
      for (const id of [...ids, undefined]) {
        const listed = await call("payment.list", id ? { chat: id } : {});
        const before = { payments: Object.values(node.getState().payments).filter((p) => !id || p.linkId === id).sort((a, b) => b.createdAt - a.createdAt).map((p) => paymentJson(p)) };
        expect(listed, id).toStrictEqual(before);
        expect(JSON.stringify(listed), id).toBe(JSON.stringify(before));
      }
      expect(((await call("payment.list", { chat: "chat-ann" })) as { payments: { id: string }[] }).payments.map((p) => p.id)).toEqual(["p2", "p3", "p1", "p5"]);
      // The token never reaches an answer.
      expect(JSON.stringify(await call("payment.list", {}))).not.toContain("cashuSecret");
      // A wait that does not come still ends at its timeout, in the same words.
      await expect(call("chat.wait", { chat: "chat-cy", until: "live", timeout: 1 })).rejects.toMatchObject({ code: "timeout", message: expect.stringMatching(/^Timed out after 1 s waiting for chat chat-cy /) });
      await expect(call("chat.wait", { chat: waiting, until: "paired", timeout: 1 })).rejects.toMatchObject({ code: "timeout" });
    } finally {
      await host.close();
    }
  });
});
