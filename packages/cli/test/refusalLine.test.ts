import { describe, expect, it } from "vitest";
import { refusedRow } from "@ghostly/browser/shared/refusals";
import type { StoredMessage } from "@ghostly/browser/shared/types";
import { chatMessageJson, messageJson } from "../src/views";
// covers: headless.events

/**
 * The line this app writes when it could not receive a contact's payment ("Could not receive 21 sats: ..."): the
 * engine keeps it as the contact's row, the apps draw it as their own line. `chat history`, `saved list` and every
 * event's `message` say so: `from: "system"` with its `notice`, never the contact's name.
 */
const row = (fields: Partial<StoredMessage>): StoredMessage => ({ linkId: "c1", id: "peer_5", text: "hi", sender: "peer", timestamp: 5, via: "datalink", ...fields });

describe("a refused payment's line in the CLI's JSON", () => {
  it("is the app's own line with its notice, not the contact's message", () => {
    const refused = refusedRow({ amount: 21, network: "testnet", reason: "The mint did not answer" });
    expect(chatMessageJson(row({ id: "peer_5_refused", ...refused }), { peerNick: "Alice" })).toMatchObject({
      id: "peer_5_refused", from: "system", nick: null, text: refused.text,
      notice: { type: "paymentRefused", amount: 21, network: "testnet", reason: "The mint did not answer" },
    });
    expect(messageJson(row({ id: `peer_spent_${"a".repeat(32)}`, ...refusedRow({ reason: "This ecash was already spent somewhere else" }) })))
      .toMatchObject({ from: "system", notice: { type: "paymentRefused", reason: "This ecash was already spent somewhere else" } });
  });

  it("leaves the contact's own words that read like it as theirs", () => {
    const { text } = refusedRow({ amount: 21, reason: "The mint did not answer" });
    const json = chatMessageJson(row({ text }), { peerNick: "Alice" });
    expect(json).toMatchObject({ from: "peer", nick: "Alice" });
    expect(json).not.toHaveProperty("notice");
  });
});
