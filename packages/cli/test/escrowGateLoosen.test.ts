// covers: payments.escrow.cli, headless.cli
import { describe, expect, it, vi } from "vitest";
import { createIdentity } from "@ghostly/core";
import type { Settings, StoredLink } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { asCliError } from "../src/errors";
import { profilePaths } from "../src/profiles";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { error, ghostly, home, ok } from "./support/cli";

/**
 * The escrow owner gate (WISP 406) is `escrowAutoApproveSats` (what passes without the owner's approval) and
 * `escrowOwnerChat` (where the owner approves). Over the socket both changed with nothing asked: raising the first or
 * clearing the second let every later escrow action through on `--confirm` alone. Loosening it now takes `confirm`,
 * and `confirmReal` too while Mainnet (Beta) escrow is on; tightening it asks nothing.
 */

function settingsNode(initial: Partial<Settings>) {
  let settings = { online: true, nick: "", relays: [], iceServers: [], mints: [], mintsInitialized: false, ...initial } as Settings;
  const updateSettings = vi.fn(async ({ settings: patch }: { settings: Partial<Settings> }) => {
    settings = { ...settings, ...patch };
    if (!settings.escrowAutoApproveSats) delete settings.escrowAutoApproveSats;
    if (typeof settings.escrowOwnerChat === "string") settings.escrowOwnerChat = settings.escrowOwnerChat.trim();
    if (!settings.escrowOwnerChat) delete settings.escrowOwnerChat;
  });
  const node = {
    getSettings: () => settings,
    getState: () => ({ links: [], groups: [], settings }),
    updateSettings,
    escrowCheckOwnerChat: async () => undefined,
  };
  const ctx = { mode: "daemon", runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {} } } as unknown as ApiContext;
  return { ctx, updateSettings, settings: () => settings };
}

const refused = (promise: Promise<unknown>) => promise.then(() => undefined, (e: unknown) => asCliError(e));

describe("loosening the escrow owner gate over the socket", () => {
  it.each([
    ["raising escrowAutoApproveSats from unset", {}, { escrowAutoApproveSats: 5000 }],
    ["raising escrowAutoApproveSats", { escrowAutoApproveSats: 1000 }, { escrowAutoApproveSats: 1001 }],
    ["clearing escrowOwnerChat", { escrowOwnerChat: "owner" }, { escrowOwnerChat: "" }],
    ["clearing escrowOwnerChat with blanks", { escrowOwnerChat: "owner" }, { escrowOwnerChat: "   " }],
    ["changing escrowOwnerChat", { escrowOwnerChat: "owner" }, { escrowOwnerChat: "someone-else" }],
  ] as const)("%s: refused without confirm and nothing is saved; with confirm it goes", async (_, initial, patch) => {
    const { ctx, updateSettings, settings } = settingsNode(initial);
    const before = { ...settings() };
    const err = await refused(callApi(ctx, "settings.set", { ...patch }));
    expect(err).toMatchObject({ code: "confirm", message: expect.stringContaining("--confirm (confirm: true over the socket)"), details: { mainnet: false } });
    expect(updateSettings).not.toHaveBeenCalled();
    expect(settings()).toEqual(before);

    await callApi(ctx, "settings.set", { ...patch, confirm: true });
    expect(updateSettings).toHaveBeenCalledWith({ settings: patch });
  });

  it("with Mainnet (Beta) escrow on: confirm alone is refused, confirm and confirmReal go", async () => {
    for (const [initial, patch] of [
      [{ escrowMainnetBeta: true }, { escrowAutoApproveSats: 5000 }],
      [{ escrowMainnetBeta: true, escrowOwnerChat: "owner" }, { escrowOwnerChat: "" }],
      // Turned on by the same call.
      [{}, { escrowMainnetBeta: true, escrowAutoApproveSats: 5000 }],
    ] as [Partial<Settings>, Record<string, unknown>][]) {
      const { ctx, updateSettings } = settingsNode(initial);
      const bare = await refused(callApi(ctx, "settings.set", { ...patch }));
      expect(bare, JSON.stringify(patch)).toMatchObject({ code: "confirm", message: expect.stringContaining("--confirm --confirm-real"), details: { mainnet: true } });
      const alone = await refused(callApi(ctx, "settings.set", { ...patch, confirm: true }));
      expect(alone, JSON.stringify(patch)).toMatchObject({ code: "confirm", message: expect.stringContaining("--confirm-real (confirmReal: true over the socket)") });
      // confirmReal without confirm is not enough either.
      expect(await refused(callApi(ctx, "settings.set", { ...patch, confirmReal: true }))).toMatchObject({ code: "confirm" });
      expect(updateSettings).not.toHaveBeenCalled();
      await callApi(ctx, "settings.set", { ...patch, confirm: true, confirmReal: true });
      expect(updateSettings).toHaveBeenCalledTimes(1);
    }
  });

  it.each([
    ["lowering escrowAutoApproveSats", { escrowAutoApproveSats: 5000 }, { escrowAutoApproveSats: 100 }],
    ["lowering escrowAutoApproveSats to 0", { escrowAutoApproveSats: 5000 }, { escrowAutoApproveSats: 0 }],
    ["the amount already stored", { escrowAutoApproveSats: 5000 }, { escrowAutoApproveSats: 5000 }],
    ["setting escrowOwnerChat where none was", {}, { escrowOwnerChat: "owner" }],
    ["setting escrowOwnerChat where none was, Mainnet on", { escrowMainnetBeta: true }, { escrowOwnerChat: "owner" }],
    ["the owner chat already stored", { escrowOwnerChat: "owner", escrowMainnetBeta: true }, { escrowOwnerChat: " owner " }],
    ["clearing an owner chat never set", {}, { escrowOwnerChat: "" }],
    ["another setting", { escrowMainnetBeta: true, escrowOwnerChat: "owner" }, { sendTyping: false }],
  ] as const)("%s needs neither flag", async (_, initial, patch) => {
    const { ctx, updateSettings } = settingsNode(initial);
    await callApi(ctx, "settings.set", { ...patch });
    expect(updateSettings).toHaveBeenCalledTimes(1);
  });

  it("engine updateSettings asks the same", async () => {
    const { ctx, updateSettings } = settingsNode({ escrowOwnerChat: "owner" });
    const call = (extra: Record<string, unknown>) => callApi(ctx, "engine.call", { method: "updateSettings", params: { settings: { escrowAutoApproveSats: 5000 } }, ...extra });
    expect(await refused(call({}))).toMatchObject({ code: "confirm", details: { settings: ["escrowAutoApproveSats"] } });
    expect(updateSettings).not.toHaveBeenCalled();
    await call({ confirm: true });
    expect(updateSettings).toHaveBeenCalledTimes(1);

    const mainnet = settingsNode({ escrowMainnetBeta: true, escrowOwnerChat: "owner" });
    const clear = (extra: Record<string, unknown>) => callApi(mainnet.ctx, "engine.call", { method: "updateSettings", params: { settings: { escrowOwnerChat: "" } }, ...extra });
    expect(await refused(clear({ confirm: true }))).toMatchObject({ code: "confirm", message: expect.stringContaining("--confirm-real") });
    expect(mainnet.updateSettings).not.toHaveBeenCalled();
    await clear({ confirm: true, confirmReal: true });
    expect(mainnet.updateSettings).toHaveBeenCalledTimes(1);
  });
});

describe("ghostly settings set on the escrow owner gate", () => {
  it("refuses a raise or a clear without --confirm (exit 5, unchanged), takes it with --confirm, and --confirm-real with Mainnet on", { timeout: 120_000 }, async () => {
    const dir = home("settings-escrow-gate");
    ok(await ghostly(["--home", dir, "status"]));
    const store = await openPersistentIndexedDb(profilePaths(dir, "default").db);
    const { db } = await import("@ghostly/browser/engine/db");
    const owner = createIdentity().pubKeyZ32;
    await db.putLink({ id: "chat-owner", profile: "paired-chat/1", createdAt: 1, label: "owner", seedB64: createIdentity().seedB64,
      encKeyB64: createIdentity().seedB64, peerPubKeyZ32: owner, participationSeed: createIdentity().seedB64,
      pairedPeerKey: owner, peerTrust: { version: 1 } } as StoredLink);
    await store.close();
    const set = (...args: string[]) => ghostly(["--home", dir, "settings", "set", ...args]);
    const shown = async () => ok(await ghostly(["--home", dir, "settings", "get"]));

    // Tightening: an owner chat where none was.
    expect(ok(await set("escrowOwnerChat", "owner")).escrowOwnerChat).toBe("owner");
    expect(error(await set("escrowAutoApproveSats", "5000"), "confirm", 5).message).toContain("--confirm");
    expect((await shown()).escrowAutoApproveSats).toBe(0);
    expect(ok(await set("escrowAutoApproveSats", "5000", "--confirm")).escrowAutoApproveSats).toBe(5000);
    // Lowering it asks nothing.
    expect(ok(await set("escrowAutoApproveSats", "100")).escrowAutoApproveSats).toBe(100);

    expect(ok(await set("escrowMainnetBeta", "true")).escrowMainnetBeta).toBe(true);
    expect(error(await set("escrowOwnerChat", '""', "--confirm"), "confirm", 5).message).toContain("--confirm-real");
    expect((await shown()).escrowOwnerChat).toBe("owner");
    expect(ok(await set("escrowOwnerChat", '""', "--confirm", "--confirm-real")).escrowOwnerChat).toBe("");
  });
});
