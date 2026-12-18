// covers: headless.cli
import { describe, expect, it, vi } from "vitest";
import { callApi, type ApiContext } from "../src/api";

/**
 * A socket key whose absence means the widest default (every enrolled device, the default role, a new device-set
 * secret, every chat's escrows, every listing type, no search) refuses "" and blank as `bad_request` naming the key,
 * as the command line answers `usage` for the empty flag. Before, `str` read "" as left out: a bot's unset variable
 * (`"device": "$DEVICE"`) synced with every device or listed every chat's escrows. Left out keeps the default.
 */
const CHAT = "ybndrfg8ejkmcpqx";

function context() {
  const enable = vi.fn(async (_options: Record<string, unknown>) => ({}));
  const sync = vi.fn(async (_options: Record<string, unknown>) => ({}));
  const escrowList = vi.fn(async (_options: Record<string, unknown>) => []);
  const escrowMarketList = vi.fn(async (_options: Record<string, unknown>) => []);
  const chatView = (ref: string) => (ref === CHAT ? { id: CHAT } : undefined);
  const ctx = {
    mode: "daemon",
    companion: { enable, sync },
    runtime: { server: { node: { escrowList, escrowMarketList, chatView } }, paths: { name: "default" } },
    hub: { onEvent: () => () => {}, onState: () => () => {} },
  } as unknown as ApiContext;
  return { ctx, enable, sync, escrowList, escrowMarketList };
}

const EMPTY = ["", " ", "\t\n"];

describe("socket keys given empty or blank", () => {
  it("companion.sync device: refused naming device, never every device", async () => {
    const { ctx, sync } = context();
    for (const device of EMPTY) {
      await expect(callApi(ctx, "companion.sync", { device }), JSON.stringify(device)).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("device") });
    }
    expect(sync).not.toHaveBeenCalled();
    await callApi(ctx, "companion.sync", {});
    expect(sync).toHaveBeenLastCalledWith({ device: undefined, scopes: [], timeoutSeconds: undefined });
    await callApi(ctx, "companion.sync", { device: "laptop" });
    expect(sync).toHaveBeenLastCalledWith({ device: "laptop", scopes: [], timeoutSeconds: undefined });
  });

  it("companion.on role and deviceSetSecret: refused naming the key, never the default role or a new secret", async () => {
    const { ctx, enable } = context();
    for (const key of ["role", "deviceSetSecret"]) {
      for (const value of EMPTY) {
        await expect(callApi(ctx, "companion.on", { [key]: value }), `${key} ${JSON.stringify(value)}`).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining(key) });
      }
    }
    expect(enable).not.toHaveBeenCalled();
    await callApi(ctx, "companion.on", {});
    expect(enable).toHaveBeenLastCalledWith({ role: undefined, deviceSetSecret: undefined, devices: [], revoke: [], showSecret: false });
    await callApi(ctx, "companion.on", { role: "client", deviceSetSecret: "c2VjcmV0" });
    expect(enable).toHaveBeenLastCalledWith({ role: "client", deviceSetSecret: "c2VjcmV0", devices: [], revoke: [], showSecret: false });
  });

  it("escrow.list state and chat: refused naming the key, never every escrow of every chat", async () => {
    const { ctx, escrowList } = context();
    for (const key of ["state", "chat"]) {
      for (const value of EMPTY) {
        await expect(callApi(ctx, "escrow.list", { [key]: value }), `${key} ${JSON.stringify(value)}`).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining(key) });
      }
    }
    expect(escrowList).not.toHaveBeenCalled();
    await expect(callApi(ctx, "escrow.list", {})).resolves.toEqual({ escrows: [] });
    expect(escrowList).toHaveBeenLastCalledWith({ linkId: undefined, state: undefined });
    await callApi(ctx, "escrow.list", { chat: CHAT, state: "settled" });
    expect(escrowList).toHaveBeenLastCalledWith({ linkId: CHAT, state: "settled" });
  });

  it("escrow.market.list type, search and chat: refused naming the key, never every listing", async () => {
    const { ctx, escrowMarketList } = context();
    for (const key of ["type", "search", "chat"]) {
      for (const value of EMPTY) {
        await expect(callApi(ctx, "escrow.market.list", { [key]: value }), `${key} ${JSON.stringify(value)}`).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining(key) });
      }
    }
    expect(escrowMarketList).not.toHaveBeenCalled();
    await expect(callApi(ctx, "escrow.market.list", {})).resolves.toEqual({ listings: [] });
    expect(escrowMarketList).toHaveBeenLastCalledWith({ linkId: undefined, listingType: undefined, search: undefined });
    await callApi(ctx, "escrow.market.list", { chat: CHAT, type: "offer", search: "lamp" });
    expect(escrowMarketList).toHaveBeenLastCalledWith({ linkId: CHAT, listingType: "offer", search: "lamp" });
  });
});
