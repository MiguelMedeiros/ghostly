import { expect, test } from "vitest";
import { normalizeNostrRelay } from "../src/nostr/relays";
import { irohRelayProblem } from "../src/platform/irohWeb";
import { iceServerProblem } from "../src/shared/ice";
import { hyperdhtRelayProblem } from "../src/shared/hyperdhtRelay";
import { pushRelayProblem } from "../src/shared/pushRelay";
// covers: settings.network.iroh-relays, settings.network.hyperdht-relay, push.wake.send

/** What a refusal says, thrown or returned. */
const said = (refuse: () => string | null): string => { try { return refuse() ?? ""; } catch (error) { return (error as Error).message; } };

// `updateSettings` hands these refusals back as they are (the CLI's `engine call`, a log): the address in them is said
// without its user, password, query or fragment, as `shownAddress` says it.
test("a refused relay or TURN address is said without its user, password or token", () => {
  const nsec = `nsec1${"s3cret".repeat(10)}`;
  const refusals: [string, () => string | null, string][] = [
    ["iroh, not parsed", () => irohRelayProblem("https://alice:s3cret@iroh lan/"), "Not a relay address: https://iroh lan/"],
    ["iroh, wrong scheme", () => irohRelayProblem("wss://alice:s3cret@iroh.lan/"), "Use an https:// relay address: wss://iroh.lan/"],
    ["iroh, credentials and a query", () => irohRelayProblem("https://alice:s3cret@iroh.lan/?token=t0k"), "Not a relay address: https://iroh.lan/"],
    ["iroh, credentials alone", () => irohRelayProblem("https://alice:s3cret@iroh.lan/"), "Leave the user and password out of the address"],
    ["iroh, a user alone", () => irohRelayProblem("https://alice@iroh.lan"), "Leave the user and password out of the address"],
    ["iroh, credentials and no DNS name", () => irohRelayProblem("https://alice:s3cret@iroh,lan/"), "Not a relay address: https://iroh,lan/"],
    ["iroh, no DNS name", () => irohRelayProblem(`https://iroh,lan/${"p".repeat(40)}`), `Not a relay address: https://iroh,lan/${"p".repeat(23)}…`],
    ["hyperdht, credentials and a fragment", () => hyperdhtRelayProblem("wss://alice:s3cret@relay.lan/#t0k"), "Not a relay address: wss://relay.lan/"],
    ["hyperdht, credentials alone", () => hyperdhtRelayProblem("wss://alice:s3cret@relay.lan"), "Leave the user and password out of the address"],
    ["hyperdht, credentials and the wrong scheme", () => hyperdhtRelayProblem("https://alice:s3cret@relay.lan"), "Use a wss:// relay address"],
    ["push, wrong scheme", () => pushRelayProblem("ftp://push.lan/?token=s3cret"), "Use an https:// relay address: ftp://push.lan/"],
    ["push, no DNS name", () => pushRelayProblem("https://push,lan/?token=s3cret"), "Not a relay address: https://push,lan/"],
    ["nostr, not parsed", () => normalizeNostrRelay(`wss://alice:${"s3cret".repeat(8)}@relay lan`), "Not a relay address: wss://relay lan"],
    ["nostr, a key", () => normalizeNostrRelay(nsec), "Not a relay address: (hidden)"],
    ["turn, not a TURN address", () => iceServerProblem({ urls: "turn:alice:s3cret@turn.lan/x" }), "“turn:turn.lan/x” is not a TURN or STUN address (turn:host:port)"],
  ];
  for (const [what, refuse, message] of refusals) {
    expect(said(refuse), what).toBe(message);
    expect(said(refuse), what).not.toMatch(/alice|s3cret|t0k/);
  }
});
