import { describe, expect, it, vi } from "vitest";
import type { EngineState, LinkView, StoredMessage } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { noFile } from "../src/apiKit";
import { noProfile } from "../src/profiles";
import { chatViewOf, deskOf, identitiesOf, servicesOf } from "./support/chatView";
// covers: headless.services, headless.identities, headless.chat

/**
 * A command that names a service, an identity proof, a draft or a message that is not there says so (`not_found`,
 * exit 3) and asks the engine for nothing. Before, each answered as done: `service share nope <chat>` read
 * `"shared": true`, with a contact, for a service that did not exist.
 */
function fake() {
  const link = { id: "chat-one", label: "Alice", peerPubKeyZ32: "pchat-one", createdAt: 1, lastMessageAt: 0, profile: "paired-chat/1", textDelivery: "stream", pairing: { status: "ready" },
    identities: { support: true, shared: [{ id: "proof-1", provider: "github", subject: "ana", status: "accepted", at: 1 }], received: [{ id: "their-1", provider: "github", subject: "bo", status: "verified" }] } } as unknown as LinkView;
  const rows: StoredMessage[] = [
    { linkId: "chat-one", id: "me_1", text: "hi", sender: "me", timestamp: 1, via: "datalink", delivery: "failed" },
    { linkId: "chat-one", id: "me_2", text: "got there", sender: "me", timestamp: 2, via: "datalink", delivery: "delivered" },
    { linkId: "chat-one", id: "peer_1", text: "their words", sender: "peer", timestamp: 3, via: "datalink" },
  ];
  const node = {
    chatView: chatViewOf, getState: () => ({ links: [link], groups: [], settings: {}, transport: {},
      services: [{ id: "svc-1", name: "Notes", target: "http://127.0.0.1:8080", enabled: true, sharedWith: [], requests: 0 }],
      identityProofs: [{ id: "proof-1", provider: "github", subject: "ana", verified: true, issuedAt: 1, expiresAt: 4_102_444_800, sharedWith: [] }],
      payments: { "pay-1": { id: "pay-1", linkId: "chat-one", kind: "request", direction: "in", state: "pending", amount: 21, createdAt: 1 },
        "sent-1": { id: "sent-1", linkId: "chat-one", kind: "payment", direction: "out", state: "settled", amount: 5, createdAt: 2 },
        "got-1": { id: "got-1", linkId: "chat-one", kind: "payment", direction: "in", state: "settled", amount: 7, createdAt: 3 },
        "elsewhere-1": { id: "elsewhere-1", linkId: "chat-two", kind: "request", direction: "in", state: "pending", amount: 9, createdAt: 4 } },
      wallet: { networks: { testnet: { lightnings: [{ card: "main", name: "Main", receive: true }] } } } }) as unknown as EngineState,
    get identities() { return identitiesOf(this); },
    get services() { return servicesOf(this); },
    // The payments as the state lists them, read without it (`node.desk`).
    get desk() { return deskOf(this); },
    getMessage: vi.fn(async (linkId: string, id: string) => rows.find((m) => m.linkId === linkId && m.id === id)),
    removeService: vi.fn(), setServiceEnabled: vi.fn(), setServiceShared: vi.fn(),
    removeIdentityProof: vi.fn(async () => {}), withdrawIdentityProof: vi.fn(async () => {}), cancelIdentityProof: vi.fn(),
    retryMessage: vi.fn(async () => {}),
    shareIdentityProof: vi.fn(async () => {}), recheckIdentityProof: vi.fn(async () => {}),
    checkPayment: vi.fn(async () => {}), reclaimPayment: vi.fn(async () => {}), payRequest: vi.fn(async () => {}), lightningSetReceive: vi.fn(async () => {}), lightningRename: vi.fn(async () => {}),
    saveMessage: vi.fn(async () => ({ error: "That message is not in this chat" })),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("a service that is not there", () => {
  it("is not_found for enable, remove and share, and the engine is not asked", async () => {
    const { ctx, node } = fake();
    const gone = { code: "not_found", message: 'No service "nope" (ghostly service list)' };
    await expect(callApi(ctx, "service.enable", { service: "nope" })).rejects.toMatchObject(gone);
    await expect(callApi(ctx, "service.remove", { service: "nope" })).rejects.toMatchObject(gone);
    await expect(callApi(ctx, "service.share", { service: "nope", chat: "Alice" })).rejects.toMatchObject(gone);
    expect(node.setServiceEnabled).not.toHaveBeenCalled();
    expect(node.removeService).not.toHaveBeenCalled();
    expect(node.setServiceShared).not.toHaveBeenCalled();
  });

  it("one that is there is enabled, shared and removed as before", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "service.enable", { service: "svc-1", off: true })).toEqual({ service: "svc-1", enabled: false });
    expect(node.setServiceEnabled).toHaveBeenCalledWith({ serviceId: "svc-1", enabled: false });
    expect(await callApi(ctx, "service.share", { service: "svc-1", chat: "Alice" })).toEqual({ service: "svc-1", chat: "chat-one", shared: true });
    expect(node.setServiceShared).toHaveBeenCalledWith({ serviceId: "svc-1", peerPubKeyZ32: "pchat-one", shared: true });
    expect(await callApi(ctx, "service.remove", { service: "svc-1" })).toEqual({ removed: "svc-1" });
    expect(node.removeService).toHaveBeenCalledWith({ serviceId: "svc-1" });
  });
});

describe("an identity proof or a draft that is not there", () => {
  it("is not_found for remove, withdraw and cancel, and the engine is not asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.remove", { id: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No identity proof "nope" (ghostly identity list)' });
    await expect(callApi(ctx, "identity.withdraw", { chat: "Alice", id: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No identity proof "nope" shared in this chat (ghostly identity contact chat-one)' });
    await expect(callApi(ctx, "identity.cancel", { draft: "nope" })).rejects.toMatchObject({ code: "not_found", message: "No such draft here: it is kept by the daemon that made it, for 30 minutes and while fewer than 4 newer ones wait" });
    expect(node.removeIdentityProof).not.toHaveBeenCalled();
    expect(node.withdrawIdentityProof).not.toHaveBeenCalled();
    expect(node.cancelIdentityProof).not.toHaveBeenCalled();
  });

  it("a proof that is there is withdrawn from its chat and removed as before", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "identity.withdraw", { chat: "Alice", id: "proof-1" })).toEqual({ chat: "chat-one", withdrawn: "proof-1" });
    expect(node.withdrawIdentityProof).toHaveBeenCalledWith({ linkId: "chat-one", id: "proof-1" });
    expect(await callApi(ctx, "identity.remove", { id: "proof-1" })).toEqual({ removed: "proof-1" });
    expect(node.removeIdentityProof).toHaveBeenCalledWith({ id: "proof-1" });
  });
});

describe("a message that is not there", () => {
  it("is not_found for retry, read as one row; one that is there is retried", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "chat.retry", { chat: "Alice", message: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No message "nope" in this chat (ghostly chat history Alice)' });
    expect(node.retryMessage).not.toHaveBeenCalled();
    expect(await callApi(ctx, "chat.retry", { chat: "Alice", message: "me_1" })).toEqual({ chat: "chat-one", messageId: "me_1" });
    expect(node.retryMessage).toHaveBeenCalledWith({ linkId: "chat-one", messageId: "me_1" });
  });

  it("a delivered message, or the contact's own, is refused for retry and the engine is not asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "chat.retry", { chat: "Alice", message: "me_2" })).rejects.toMatchObject({ code: "refused", message: "Nothing to send again: it was delivered" });
    await expect(callApi(ctx, "chat.retry", { chat: "Alice", message: "peer_1" })).rejects.toMatchObject({ code: "not_found", message: 'No message "peer_1" of yours in this chat: only your own messages are sent again (ghostly chat history Alice)' });
    expect(node.retryMessage).not.toHaveBeenCalled();
  });
});

describe("a payment, a proof or a Lightning card that is not there", () => {
  it("is not_found for share, recheck, payment check and reclaim, lightning default and rename, and the engine is not asked", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "identity.share", { chat: "Alice", id: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No identity proof "nope" (ghostly identity list)' });
    await expect(callApi(ctx, "identity.recheck", { chat: "Alice", id: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No identity proof "nope" from this contact (ghostly identity contact chat-one)' });
    await expect(callApi(ctx, "payment.check", { chat: "Alice", payment: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No payment "nope" in this chat (ghostly payment list --chat chat-one)' });
    // A name every object has (the payments are a plain record) is not a payment either: before, the engine was asked.
    for (const payment of ["nope", "constructor", "toString", "__proto__"])
      await expect(callApi(ctx, "payment.reclaim", { payment })).rejects.toMatchObject({ code: "not_found", message: `No payment "${payment}" (ghostly payment list)` });
    await expect(callApi(ctx, "lightning.default", { card: "nope" })).rejects.toMatchObject({ code: "not_found", message: 'No Lightning card "nope" on testnet (ghostly wallet list)' });
    await expect(callApi(ctx, "lightning.rename", { card: "nope", name: "x" })).rejects.toMatchObject({ code: "not_found", message: 'No Lightning card "nope" on testnet (ghostly wallet list)' });
    // A card of another network is not this one's.
    await expect(callApi(ctx, "lightning.default", { card: "main", network: "mainnet" })).rejects.toMatchObject({ code: "not_found", message: 'No Lightning card "main" on mainnet (ghostly wallet list)' });
    for (const call of [node.shareIdentityProof, node.recheckIdentityProof, node.checkPayment, node.reclaimPayment, node.lightningSetReceive, node.lightningRename]) expect(call).not.toHaveBeenCalled();
  });

  it("chat pay-request names the id quoted and where the payments are, and tells a payment from a request", async () => {
    const { ctx, node } = fake();
    // Before: `No request nope in this chat`, unquoted, nothing to run next, and the same for a payment of this chat.
    const none = (id: string) => ({ code: "not_found", message: `No request ${JSON.stringify(id)} in this chat (ghostly payment list --chat chat-one)` });
    await expect(callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "nope" })).rejects.toMatchObject(none("nope"));
    await expect(callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "elsewhere-1" })).rejects.toMatchObject(none("elsewhere-1"));
    await expect(callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "sent-1" })).rejects.toMatchObject({ code: "not_found",
      message: '"sent-1" is a payment you sent, not a request: chat pay-request pays a request the contact made of you (ghostly payment list --chat chat-one)' });
    await expect(callApi(ctx, "chat.payRequest", { chat: "Alice", payment: "got-1" })).rejects.toMatchObject({ code: "not_found",
      message: '"got-1" is a payment you received, not a request: chat pay-request pays a request the contact made of you (ghostly payment list --chat chat-one)' });
    expect(node.payRequest).not.toHaveBeenCalled();
  });

  it("a secret given as the id is described, not said back", async () => {
    const { ctx } = fake();
    // A private key pasted in the wrong place: the refusal says what it looks like, as a refused flag's value does.
    const nsec = `nsec1${"q".repeat(58)}`, said = "(a private key)";
    const refusals: [string, Record<string, unknown>, string][] = [
      ["service.remove", { service: nsec }, `No service ${said} (ghostly service list)`],
      ["identity.remove", { id: nsec }, `No identity proof ${said} (ghostly identity list)`],
      ["identity.share", { chat: "Alice", id: nsec }, `No identity proof ${said} (ghostly identity list)`],
      ["identity.withdraw", { chat: "Alice", id: nsec }, `No identity proof ${said} shared in this chat (ghostly identity contact chat-one)`],
      ["identity.recheck", { chat: "Alice", id: nsec }, `No identity proof ${said} from this contact (ghostly identity contact chat-one)`],
      ["payment.check", { chat: "Alice", payment: nsec }, `No payment ${said} in this chat (ghostly payment list --chat chat-one)`],
      ["payment.reclaim", { payment: nsec }, `No payment ${said} (ghostly payment list)`],
      ["chat.payRequest", { chat: "Alice", payment: nsec }, `No request ${said} in this chat (ghostly payment list --chat chat-one)`],
      ["lightning.default", { card: nsec }, `No Lightning card ${said} on testnet (ghostly wallet list)`],
      ["chat.retry", { chat: "Alice", message: nsec }, `No message ${said} in this chat (ghostly chat history Alice)`],
      ["saved.remove", { chat: "Alice", message: nsec }, `No saved message ${said} in this chat (ghostly saved list shows the saved ones)`],
    ];
    for (const [method, params, message] of refusals) {
      const error = await callApi(ctx, method, params).catch((e: Error) => e);
      expect(error, method).toMatchObject({ code: "not_found", message });
      expect((error as Error).message, method).not.toContain(nsec);
    }
    expect(noFile(nsec).message).toBe(`No file ${said} (ghostly file list <chat|group>)`);
    // A short id is still quoted as given.
    expect(noFile("f-1", { group: false, ref: "Alice" }).message).toBe('No file "f-1" in this chat (ghostly file list Alice)');
    expect(noProfile(nsec).message).toBe(`No profile ${said} (ghostly profile list, or ghostly profile create <name>)`);
    expect(noProfile("nobody").message).toBe('No profile "nobody" (ghostly profile list, or ghostly profile create nobody)');
  });

  it("one that is there goes to the engine as before", async () => {
    const { ctx, node } = fake();
    await callApi(ctx, "identity.share", { chat: "Alice", id: "proof-1" });
    expect(node.shareIdentityProof).toHaveBeenCalledWith({ linkId: "chat-one", id: "proof-1" });
    await callApi(ctx, "payment.check", { chat: "Alice", payment: "pay-1" });
    expect(node.checkPayment).toHaveBeenCalledWith({ linkId: "chat-one", paymentId: "pay-1" });
    await callApi(ctx, "payment.reclaim", { payment: "pay-1" });
    expect(node.reclaimPayment).toHaveBeenCalledWith({ paymentId: "pay-1" });
    expect(await callApi(ctx, "lightning.rename", { card: "main", name: "Tips" })).toEqual({ network: "testnet", card: "main", name: "Tips" });
    expect(await callApi(ctx, "lightning.default", { card: "main" })).toEqual({ network: "testnet", receive: "main" });
  });
});
