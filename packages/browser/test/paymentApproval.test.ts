import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { GhostlyNode } from "../src/engine/node";
import { intentRepository } from "../src/engine/paymentAdapters/persistence";
// covers: payments.chat.review, payments.chat.reconcile

it("does not execute a saved review after its request has already settled", async () => {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false });
  const link = { requirePaymentSupport: vi.fn().mockResolvedValue(undefined), allowsPayment: vi.fn(() => true) };
  vi.spyOn(node["links"], "get").mockReturnValue({ link } as never);
  vi.spyOn(node["desk"], "payment").mockReturnValue({ state: "settled" } as never);
  const execute = vi.spyOn(node["paymentCoordinator"], "approve");
  const id = crypto.randomUUID();
  await intentRepository.put({ review: {
    id, requestId: "request", linkId: "chat", payee: "peer", amount: 10, fee: 2, feeCap: 2,
    state: "pending", createdAt: Date.now(), expiresAt: Date.now() + 60000,
    method: "cashu", network: "cashu-test", provider: "https://testnut.cashu.space",
    address: "request", asset: "BTC", unit: "sat",
  }, prepared: {} });
  await expect(node.approvePayment({ id })).rejects.toThrow("no longer awaiting payment");
  expect(execute).not.toHaveBeenCalled();
  expect((await intentRepository.get(id))?.review.state).toBe("pending");
});

// The chat is opened for the payment, and the contact's app answers at once what it settled or closed meanwhile:
// the request read before the chat came up is no longer the one to pay.
it.each([
  ["closed by the contact", { state: "failed", closed: true }, false, "no longer awaiting payment"],
  ["paid from another wallet", { state: "settled" }, false, "no longer awaiting payment"],
  ["paid here from the chat", { state: "pending" }, true, "already has a payment"],
])("does not execute a saved review once its request was %s while the chat was opening", async (_name, after, payingHere, error) => {
  const node = new GhostlyNode({ onState: vi.fn(), onMessages: vi.fn(), onCallSignal: vi.fn() }, { automaticWallets: false });
  let up!: () => void;
  const link = { requirePaymentSupport: vi.fn(() => new Promise<void>((resolve) => (up = resolve))), allowsPayment: vi.fn(() => true) };
  vi.spyOn(node["links"], "get").mockReturnValue({ link } as never);
  let request: Record<string, unknown> = { id: "request", state: "pending" };
  vi.spyOn(node["desk"], "payment").mockImplementation(() => request as never);
  let paying = false;
  vi.spyOn(node["desk"], "payingRequest").mockImplementation(() => paying);
  const execute = vi.spyOn(node["paymentCoordinator"], "approve");
  const id = crypto.randomUUID();
  await intentRepository.put({ review: {
    id, requestId: "request", linkId: "chat", payee: "peer", amount: 10, fee: 2, feeCap: 2,
    state: "pending", createdAt: Date.now(), expiresAt: Date.now() + 60000,
    method: "cashu", network: "cashu-test", provider: "https://testnut.cashu.space",
    address: "request", asset: "BTC", unit: "sat",
  }, prepared: {} });
  const approving = node.approvePayment({ id });
  await vi.waitFor(() => expect(link.requirePaymentSupport).toHaveBeenCalledOnce());
  request = { id: "request", ...after };
  paying = payingHere;
  up();
  await expect(approving).rejects.toThrow(error);
  expect(execute).not.toHaveBeenCalled();
  expect((await intentRepository.get(id))?.review.state).toBe("pending");
});
