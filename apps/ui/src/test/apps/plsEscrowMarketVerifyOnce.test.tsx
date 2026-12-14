import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toZ32 } from "@ghostly/core";
import { ChatAppsDialog } from "../../components/apps/ChatAppsDialog";
import { forgetAppsAvailable } from "../../lib/apps/flag";
import { forgetInstalledApps } from "../../lib/apps/installed";
import { setAppOpener } from "../../lib/apps/open";
import { MarketTab } from "../../miniapps/plsEscrowStudio/MarketTab";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import {
  formatPlsMarketBlock,
  getSeededDemoMarketListings,
  hexToBytesStrict,
  sha256HexUtf8,
  signPlsMarketListing,
  type PlsMarketListingFrame,
} from "../../miniapps/plsEscrowStudio/codec";
import { studioTranslatorFor } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: apps.pls-escrow-studio

// Counts the signature checks at the Studio's codec, the module the Market reads them through: the badge's own
// verifyPlsMarketListing calls, and the reducer's (one BIP-340 verify per entry it is given). Counting at
// `@noble/curves` would miss them: the codec's plsEscrow is `@ghostly/core`'s, which the test runner does not transform.
const counter = vi.hoisted(() => ({ reduced: 0, badge: 0 }));
vi.mock("../../miniapps/plsEscrowStudio/codec", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../miniapps/plsEscrowStudio/codec")>();
  const verifyPlsMarketListing = ((...a: Parameters<typeof m.verifyPlsMarketListing>) => {
    counter.badge++;
    return m.verifyPlsMarketListing(...a);
  }) as typeof m.verifyPlsMarketListing;
  const reducePlsMarketListings = ((...a: Parameters<typeof m.reducePlsMarketListings>) => {
    counter.reduced += Array.from(a[0]).length;
    return m.reducePlsMarketListings(...a);
  }) as typeof m.reducePlsMarketListings;
  return { ...m, verifyPlsMarketListing, reducePlsMarketListings };
});
/** Every signature check since the last reset: the reducer's and the badge's. */
const verifies = () => counter.reduced + counter.badge;
vi.mock("../../lib/apps/runnerCheck", () => ({
  runnerAvailable: vi.fn(async () => true),
  runnerPolicy: vi.fn(async () => true),
  forgetRunnerCheck: () => {},
  isRunnerPolicy: () => true,
}));

const p50 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const r1 = (x: number) => Math.round(x * 10) / 10;
const reset = () => {
  counter.reduced = 0;
  counter.badge = 0;
};

// Each test signs with its own key seed: the badge cache lives for the whole module.
function listing(seed: string, i: number, extra: Partial<{ title: string; createdAt: number; ghostlyPeer: string }> = {}): PlsMarketListingFrame {
  return signPlsMarketListing(hexToBytesStrict(sha256HexUtf8(`${seed}-key-${i}`))!, {
    id: `pls-${seed}-${String(i).padStart(4, "0")}`,
    listingType: i % 3 === 0 ? "arbitrator" : "offer",
    status: "active",
    title: extra.title ?? `Listing ${i}`,
    summary: "A market listing",
    description: "A market listing for the verify count.",
    priceSats: 1000 + i,
    ...(extra.ghostlyPeer && { ghostlyPeer: extra.ghostlyPeer }),
    createdAt: extra.createdAt ?? 1_770_000_000 + i,
  });
}
const listings = (seed: string, n: number) => Array.from({ length: n }, (_, i) => listing(seed, i));

function marketTab(entries: readonly unknown[]) {
  // Inline callbacks, as PlsEscrowStudio passes them: a parent redraw gives new ones every time.
  return (
    <MarketTab
      entries={entries}
      onAddEntries={() => {}}
      onSelectArbitrator={() => {}}
      canSendToChat={false}
      sendingToChat={false}
      onCopyBlock={async () => true}
      onCopySecret={async () => true}
      onSendBlockToChat={() => {}}
      s={studioTranslatorFor("en")}
      language="en"
    />
  );
}

beforeEach(() => {
  reset();
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.stubEnv("VITE_APPS_TEST", "1");
  fakeEngine.appRunner = "/app-frame.html";
  setAppOpener(vi.fn(async () => {}));
  fakeEngine.on("appList", () => []).on("appBuiltIns", () => []).on("appStoreList", () => []).on("appCheckUpdates", () => []);
});
afterEach(() => {
  setAppOpener(null);
  forgetAppsAvailable();
  forgetInstalledApps();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("PLS Escrow Studio Market: each listing's signature is verified once, not at every render", () => {
  it("200 listings: the mount verifies each badge once; keystrokes and redraws verify nothing; a changed listing verifies once", () => {
    const N = 200;
    const entries = listings("once", N);

    let t = performance.now();
    const r = renderApp(marketTab(entries));
    const mountMs = performance.now() - t;
    expect(screen.getAllByTestId("pls-market-card")).toHaveLength(N);
    expect(screen.getAllByTestId("pls-market-verified-badge")).toHaveLength(N);
    const mount = { badge: counter.badge, verifies: verifies() };
    expect(mount.badge).toBeLessThanOrEqual(N);

    const searchMs: number[] = [];
    const searchVerifies: number[] = [];
    const word = "Listing";
    for (let k = 1; k <= word.length; k++) {
      reset();
      t = performance.now();
      fireEvent.change(screen.getByTestId("pls-market-search"), { target: { value: word.slice(0, k) } });
      searchMs.push(performance.now() - t);
      searchVerifies.push(verifies());
    }
    expect(searchVerifies).toEqual(Array(word.length).fill(0));
    expect(screen.getAllByTestId("pls-market-verified-badge")).toHaveLength(N);

    const importMs: number[] = [];
    const importVerifies: number[] = [];
    const pasted = "hello market";
    for (let k = 1; k <= 7; k++) {
      reset();
      t = performance.now();
      fireEvent.change(screen.getByTestId("pls-market-import-textarea"), { target: { value: pasted.slice(0, k) } });
      importMs.push(performance.now() - t);
      importVerifies.push(verifies());
    }
    expect(importVerifies).toEqual(Array(7).fill(0));

    // A parent redraw: same entries, new inline callbacks.
    reset();
    act(() => r.rerender(marketTab(entries)));
    expect(verifies()).toBe(0);

    // A new array holding the same listings: the reducer reads them again, the badge does not.
    reset();
    act(() => r.rerender(marketTab([...entries])));
    expect(counter.badge).toBe(0);
    expect(counter.reduced).toBe(N);

    // One listing re-signed with new content (same author and id, newer): only that one gets a badge verify.
    const edited = listing("once", 7, { title: "Listing 7, edited", createdAt: entries[7]!.createdAt + 60 });
    expect(edited.sig).not.toBe(entries[7]!.sig);
    reset();
    act(() => r.rerender(marketTab([...entries.slice(0, 7), edited, ...entries.slice(8)])));
    expect(counter.badge).toBe(1);
    expect(screen.getAllByTestId("pls-market-verified-badge")).toHaveLength(N);

    console.log(
      `MarketTab n=${N}: mount ${r1(mountMs)} ms / ${mount.verifies} signature checks (${mount.badge} for the badge); ` +
        `search keystroke p50 ${r1(p50(searchMs))} ms, verifies ${JSON.stringify(searchVerifies)}; ` +
        `import-box keystroke p50 ${r1(p50(importMs))} ms, verifies ${JSON.stringify(importVerifies)}`,
    );
  }, 120_000);

  it("draws the Verified badge on a valid listing and drops a tampered one", () => {
    const valid = listing("badge", 1);
    const tampered: PlsMarketListingFrame = { ...listing("badge", 2), title: "Tampered after signing" };
    renderApp(marketTab([valid, tampered]));
    const cards = screen.getAllByTestId("pls-market-card");
    expect(cards.map((c) => c.getAttribute("data-listing-id"))).toEqual([valid.id]);
    expect(cards[0]!.querySelector('[data-testid="pls-market-verified-badge"]')).not.toBeNull();
  });

  it("Studio over a chat: a parent redraw and a Builder keystroke with the Market tab hidden verify nothing", async () => {
    const N = 50;
    const me = toZ32(new Uint8Array(32).fill(41));
    const ana = toZ32(new Uint8Array(32).fill(42));
    fakeEngine.setState({
      links: [{ id: "link-1", peerPubKey: ana, participationKey: me, peerParticipationKey: ana, dataLink: "ready" } as never],
      groups: [],
    });
    const ls = Array.from({ length: N }, (_, i) => listing("chat", i, { ghostlyPeer: ana }));
    fakeEngine.on("messagePage", () => ({
      messages: ls.map((l, i) => ({ id: `m${i}`, linkId: "link-1", via: "datalink", text: formatPlsMarketBlock(l), sender: "peer", timestamp: i + 1 })),
      more: false,
    }));
    const ui = () => <ChatAppsDialog linkId="link-1" name="Ana" onClose={() => {}} />;
    const r = renderApp(ui());
    fireEvent.click(await screen.findByTestId("chat-studio-pls-escrow-open"));
    await screen.findByTestId("pls-escrow-studio");
    fireEvent.click(screen.getByTestId("pls-studio-dev-toggle"));
    fireEvent.click(screen.getByTestId("pls-tab-market"));
    await waitFor(() => expect(screen.getAllByTestId("pls-market-card").length).toBeGreaterThanOrEqual(N));

    const redraws: number[] = [];
    for (let k = 0; k < 3; k++) {
      reset();
      act(() => r.rerender(ui()));
      redraws.push(verifies());
    }
    expect(redraws).toEqual([0, 0, 0]);

    fireEvent.click(screen.getByTestId("pls-tab-builder"));
    const keys: number[] = [];
    const title = "Logo";
    for (let k = 1; k <= title.length; k++) {
      reset();
      fireEvent.change(screen.getByTestId("pls-input-title"), { target: { value: title.slice(0, k) } });
      keys.push(verifies());
    }
    expect(keys).toEqual([0, 0, 0, 0]);
  }, 120_000);

  it("Studio over a group roster: Market and the hidden Protected Payment view reduce the listings once between them, an Import once more", async () => {
    const N = 40;
    const me = toZ32(new Uint8Array(32).fill(51));
    const ana = toZ32(new Uint8Array(32).fill(52));
    const bob = toZ32(new Uint8Array(32).fill(53));
    fakeEngine.setState({
      settings: { nick: "Me" } as never,
      links: [],
      groups: [
        {
          id: "grp-once",
          name: "Logo deal",
          profile: "mesh",
          status: "active",
          canSend: true,
          isAdmin: true,
          createdAt: 1,
          lastMessageAt: 1,
          invited: [],
          memberLinks: {},
          members: [
            { key: me, role: "admin", me: true, nick: "Me", online: true, missing: 0 },
            { key: ana, role: "member", me: false, nick: "Ana", online: true, missing: 0 },
            { key: bob, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
          ],
        } as never,
      ],
    });
    const ls = Array.from({ length: N }, (_, i) => listing("roster", i, { ghostlyPeer: ana }));
    fakeEngine.on("messagePage", () => ({
      messages: ls.map((l, i) => ({
        id: `m${i}`,
        linkId: "group:grp-once",
        via: "datalink",
        text: formatPlsMarketBlock(l),
        sender: "peer",
        member: ana,
        timestamp: i + 1,
      })),
      more: false,
    }));
    const seeds = getSeededDemoMarketListings().length;

    // On the Apps page, no chat: Protected Payment picks its people from the group's roster.
    renderApp(<PlsEscrowStudio onClose={() => {}} />);
    expect(screen.getByTestId("pls-protected-seller-name")).toHaveTextContent("Ana");
    fireEvent.click(screen.getByTestId("pls-studio-dev-toggle"));
    fireEvent.click(screen.getByTestId("pls-tab-market"));
    await waitFor(() => expect(screen.getAllByTestId("pls-market-card").length).toBeGreaterThanOrEqual(N));
    // The seeded listings once, then the seeded and scanned ones once.
    expect(counter.reduced).toBe(seeds + (seeds + N));

    reset();
    fireEvent.change(screen.getByTestId("pls-market-import-textarea"), {
      target: { value: formatPlsMarketBlock(listing("roster-import", 1)) },
    });
    fireEvent.click(screen.getByTestId("pls-market-import-submit"));
    await screen.findByTestId("pls-market-import-feedback");
    expect(counter.reduced).toBe(seeds + N + 1);
  }, 120_000);
});
