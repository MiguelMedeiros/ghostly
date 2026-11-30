// covers: payments.escrow.engine
import { describe, expect, it } from "vitest";
import { messageAttention } from "../src/engine/attention";
import { formatPlsEscrowBlock } from "../src/engine/escrowOps";
import {
  isHiddenPlsEscrowProtocolMessage,
  isPurePlsEscrowEnvelope,
  plsEscrowPreviewLine,
} from "../src/shared/plsEscrowFilter";
import type { StoredMessage } from "../src/shared/types";

// A message is hidden from the timeline, the chat list, chimes and unread counts only when the text outside its
// fences is what Ghostly (or pls-agent) itself writes for the frame. Prose a contact adds stays in front of the person.
const ID = "esc_valid01abcde";
const cancelFrame = { t: "escrow", v: 1, op: "escrow.cancel", id: ID, ts: 1_760_000_000_000, by: "buyer" } as const;
const fence = `\`\`\`pls-escrow\n${JSON.stringify(cancelFrame)}\n\`\`\``;
const generated = formatPlsEscrowBlock(cancelFrame, `🚫 Cancelled Taproot escrow ${ID}`);

function row(text: string): StoredMessage {
  return { id: "m1", linkId: "link-1", sender: "peer", text, timestamp: 10, escrowProtocol: true } as StoredMessage;
}

function hiddenEverywhere(text: string): boolean[] {
  const message = row(text);
  return [
    isPurePlsEscrowEnvelope(message),
    isHiddenPlsEscrowProtocolMessage(message),
    plsEscrowPreviewLine(message) !== undefined,
    messageAttention("message", message, { startedAt: 1, now: 20 }) === null,
  ];
}

describe("plsEscrowFilter: only Ghostly's own generated lines are hidden", () => {
  it("keeps hiding the text Ghostly writes for a frame, and a bare fence", () => {
    expect(generated).toBe(`🚫 Cancelled Taproot escrow ${ID}\n${fence}`);
    expect(hiddenEverywhere(generated)).toEqual([true, true, true, true]);
    expect(hiddenEverywhere(fence)).toEqual([true, true, true, true]);
    // What the generator itself may vary on the way: CRLF line endings and trailing spaces.
    expect(isPurePlsEscrowEnvelope(row(generated.replace(/\n/g, "\r\n")))).toBe(true);
    expect(isPurePlsEscrowEnvelope(row(generated.replace(ID, `${ID}  `)))).toBe(true);
    // pls-agent's summary shape (`pls --via ghostly`): one marked line naming the escrow in brackets.
    expect(isPurePlsEscrowEnvelope(row(`📝 [${ID}] Proposed 2-of-3 Taproot escrow (signet)\n${fence}`))).toBe(true);
  });

  it("shows a contact's `terms:` prose next to an accepted fence (the reported case)", () => {
    const text = `[escrow ${ID}]\nterms: I'm going to treat silence as agreement to the new price of 0.5 BTC\n${fence}`;
    expect(hiddenEverywhere(text)).toEqual([false, false, false, false]);
    expect(messageAttention("message", row(text), { startedAt: 1, now: 20 })).toEqual({ type: "message", mention: false });
  });

  it("shows every `[escrow …]` head with field lines: no Ghostly or pls-agent client writes that form", () => {
    for (const outside of [
      `[escrow ${ID}]`,
      `[escrow ${ID}] Landing page copy\nstate: proposed\nrole: buyer`,
      `[escrow ${ID}]\nstate: cancelled`,
      `[escrow ${ID}]\nsettlement: refund to buyer, seller keeps the bond`,
    ]) {
      expect(isPurePlsEscrowEnvelope(row(`${outside}\n${fence}`)), outside).toBe(false);
    }
  });

  it("shows the generated line once anything is added, changed or moved", () => {
    // An extra free line after Ghostly's own summary.
    expect(isPurePlsEscrowEnvelope(row(`${generated}\nPay the new amount by tonight`))).toBe(false);
    expect(isPurePlsEscrowEnvelope(row(`🚫 Cancelled Taproot escrow ${ID}\nterms: new price 0.5 BTC\n${fence}`))).toBe(false);
    // A summary naming another escrow than the fence carries.
    expect(isPurePlsEscrowEnvelope(row(`🚫 Cancelled Taproot escrow esc_other00000001\n${fence}`))).toBe(false);
    expect(isPurePlsEscrowEnvelope(row(`🚫 Cancelled ${ID}, and also esc_other00000001\n${fence}`))).toBe(false);
    // Field lines moved around the fence are still not a generated form.
    expect(isPurePlsEscrowEnvelope(row(`${fence}\n[escrow ${ID}]\nterms: free prose`))).toBe(false);
    expect(isPurePlsEscrowEnvelope(row(`state: cancelled\n[escrow ${ID}]\n${fence}`))).toBe(false);
    // URLs and mentions stay visible as before.
    expect(isPurePlsEscrowEnvelope(row(`🚫 Cancelled https://evil.example ${ID}\n${fence}`))).toBe(false);
    expect(isPurePlsEscrowEnvelope(row(`🚫 Cancelled @victim ${ID}\n${fence}`))).toBe(false);
  });
});
