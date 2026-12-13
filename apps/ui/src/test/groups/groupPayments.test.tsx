import { act, screen, within } from "@testing-library/react";
import { useState } from "react";
import { Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { GroupMemberView, GroupPayNote, GroupView, StoredMessage } from "@ghostly/browser/shared/types";
import { GroupPaymentComposer } from "../../components/GroupPaymentComposer";
import { GroupChat } from "../../pages/GroupChat";
import { ANNOUNCE_CLEAR_MS, ANNOUNCE_WINDOW_MS } from "../../components/chat/MessageAnnouncer";
import { groupPayStatus, groupPayTitle } from "../../lib/groupPayments";
import { fakeEngine, groupView, linkView, paymentView, type StatePatch } from "../fakeEngine";
import { renderApp } from "../render";
import { everyWallet, mint, REAL_MINT, TEST_MINT } from "../payments/fixtures";

// covers: groups.payments.member, groups.payments.group-request, groups.payments.notes, payments.chat.networks

const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y"), BOB = "bob".padEnd(52, "y"), CAROL = "carol".padEnd(52, "y");
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const edge = (linkId: string, state: "open" | "waiting" = "open") => ({ linkId, state, transport: "webrtc/1" as const, lastSeenAt: 0 });
const members = [
  member({ key: ME, me: true }),
  member({ key: ALICE, nick: "Alice", role: "admin", edge: edge("edge-a") }),
  member({ key: BOB, nick: "Bob", edge: edge("edge-b") }),
  member({ key: CAROL, nick: "Carol", online: false, edge: edge("edge-c", "waiting") }),
];
const group = (patch: Partial<GroupView> = {}) => groupView({ status: "active", epoch: 1, myKey: ME, members, ...patch });
/** The edges' links as the engine shows them: payments negotiated on Alice's, none on Bob's (an older app). */
const edges = [
  linkView({ id: "edge-a", peerPubKeyZ32: "edge-peer-a", capabilities: { files: false, payments: true, methods: { cashu: true, lightning: true, arkade: true, bark: true, spark: true, bitcoin: true, usdt: true, fedimint: true } } }),
  linkView({ id: "edge-b", peerPubKeyZ32: "edge-peer-b", capabilities: { files: false, payments: false, methods: { cashu: false, lightning: false, arkade: false, bark: false, spark: false, bitcoin: false, usdt: false, fedimint: false } } }),
  linkView({ id: "edge-c", peerPubKeyZ32: "edge-peer-c", dataLink: "idle" }),
];

function composer(state: StatePatch = {}) {
  fakeEngine.setState({ groups: [group()], edges, wallet: everyWallet(), ...state });
  let closed = 0;
  const view = renderApp(<GroupPaymentComposer group={group()} onClose={() => { closed++; }} />);
  return { ...view, closed: () => closed };
}

const viewport = (width: number, height = 800) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });

describe("GroupPaymentComposer: whom first", () => {
  it("on a phone keeps Tab and Shift+Tab in the members' sheet, never on the page behind its backdrop", async () => {
    viewport(390, 844);
    try {
      fakeEngine.setState({ groups: [group()], edges, wallet: everyWallet() });
      const { user } = renderApp(<><button>Before</button><GroupPaymentComposer group={group()} onClose={() => {}} /><button>After</button></>);
      const sheet = screen.getByTestId("group-pay-recipients");
      act(() => screen.getAllByTestId("group-pay-recipient")[0].focus());
      for (const shift of [false, true]) {
        for (let i = 0; i < 6; i++) {
          await user.tab({ shift });
          expect(sheet).toContainElement(document.activeElement as HTMLElement);
        }
      }
    } finally { viewport(1024, 768); }
  });

  it("Escape closes the members' sheet and is spent there: a notice behind it that also answers Escape stays", async () => {
    fakeEngine.setState({ groups: [group()], edges, wallet: everyWallet() });
    let closed = 0;
    function Opened() {
      const [open, setOpen] = useState(true);
      return open ? <GroupPaymentComposer group={group()} onClose={() => { closed++; setOpen(false); }} /> : null;
    }
    // As the app's top notice decides (Root.tsx): once the key has gone everywhere, one nobody spent is its own.
    const spent: boolean[] = [];
    const listen = (e: KeyboardEvent) => { if (e.key === "Escape") setTimeout(() => spent.push(e.defaultPrevented)); };
    window.addEventListener("keydown", listen);
    try {
      const { user } = renderApp(<Opened />);
      act(() => screen.getAllByTestId("group-pay-recipient")[0].focus());
      await user.keyboard("{Escape}");
      await act(() => new Promise(resolve => setTimeout(resolve, 10)));
      expect(screen.queryByTestId("group-pay-recipients")).toBeNull();
      expect(closed).toBe(1);
      expect(spent).toEqual([true]);
    } finally { window.removeEventListener("keydown", listen); }
  });

  it("lists the other members; one who is away or whose app takes no payments says why and cannot be chosen", () => {
    composer();
    const rows = screen.getAllByTestId("group-pay-recipient");
    expect(rows.map(r => r.dataset.key)).toEqual([ALICE, BOB, CAROL]);
    expect(rows[0]).toBeEnabled();
    expect(rows[1]).toBeDisabled();
    expect(rows[1]).toHaveTextContent("needs an update");
    expect(rows[2]).toBeDisabled();
    expect(rows[2]).toHaveTextContent("Not reachable right now");
    expect(screen.getByTestId("group-pay-everyone")).toBeEnabled();
  });

  it("with one member: the chat's cards, and a request goes over the edge to them, on the card's rail and network only", async () => {
    const { user, engine } = composer();
    engine.on("requestPayment", () => ({ paymentId: "r1" }));
    await user.click(screen.getAllByTestId("group-pay-recipient")[0]);
    expect(screen.getByTestId("payment-composer")).toHaveTextContent("with Alice");
    await user.click(screen.getByTestId("payment-use"));
    await user.type(screen.getByTestId("payment-amount"), "21");
    await user.type(screen.getByRole("textbox", { name: "What for? (optional)" }), "tacos");
    await user.click(screen.getByTestId("payment-request"));
    expect(engine.callsTo("requestPayment")).toEqual([expect.objectContaining({ linkId: "edge-a", amount: 21, memo: "tacos", method: "cashu", rail: "cashu", network: "mainnet" })]);
  });

  it("back from the cards to whom", async () => {
    const { user } = composer();
    await user.click(screen.getAllByTestId("group-pay-recipient")[0]);
    await user.click(screen.getByTestId("payment-recipient-change"));
    expect(screen.getAllByTestId("group-pay-recipient")).toHaveLength(3);
  });

  // Choose another goes with the cards it stands on: the list that came back focused nothing, so the focus fell to the page.
  it("back from the cards by keyboard: the focus goes to the row just left, the member's or Everyone's", async () => {
    const { user } = composer();
    for (const row of [() => screen.getAllByTestId("group-pay-recipient")[0], () => screen.getByTestId("group-pay-everyone")]) {
      await user.click(row());
      act(() => screen.getByTestId("payment-recipient-change").focus());
      await user.keyboard("{Enter}");
      expect(document.activeElement).toBe(row());
    }
  });

  it("opens on Everyone when no member can be paid one to one", () => {
    composer({ edges: [] });
    expect(document.activeElement).toBe(screen.getByTestId("group-pay-everyone"));
  });

  // The list shows about six rows and comes back at its top; the focus kept the page still, so it landed out of view.
  it("in a long list, the row the focus lands on is brought into the list's view", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => member({ key: `m${i}`.padEnd(52, "y"), nick: `M${i}`, edge: edge(`edge-m${i}`) }));
    const links = ten.map((_, i) => linkView({ id: `edge-m${i}`, peerPubKeyZ32: `peer-m${i}`, capabilities: edges[0].capabilities }));
    const big = group({ members: [members[0], ...ten] });
    const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function () {});
    const last = () => scrolled.mock.contexts[scrolled.mock.contexts.length - 1];
    try {
      fakeEngine.setState({ groups: [big], edges: [], wallet: everyWallet() });
      const first = renderApp(<GroupPaymentComposer group={big} onClose={() => {}} />);
      expect(last()).toBe(screen.getByTestId("group-pay-everyone"));
      first.unmount();
      fakeEngine.setState({ groups: [big], edges: links, wallet: everyWallet() });
      const { user } = renderApp(<GroupPaymentComposer group={big} onClose={() => {}} />);
      await user.click(screen.getAllByTestId("group-pay-recipient")[7]);
      act(() => screen.getByTestId("payment-recipient-change").focus());
      await user.keyboard("{Enter}");
      expect(document.activeElement).toBe(screen.getAllByTestId("group-pay-recipient")[7]);
      expect(last()).toBe(screen.getAllByTestId("group-pay-recipient")[7]);
    } finally { scrolled.mockRestore(); }
  });

  // The sheet's head is mirrored in a right-to-left language (the step back at the right): its chevron still pointing
  // left pointed on, into the sheet's title, instead of back.
  it("the step back's chevron is mirrored in a right-to-left language", async () => {
    const { user } = composer();
    await user.click(screen.getAllByTestId("group-pay-recipient")[0]);
    expect(screen.getByTestId("payment-recipient-change").querySelector("svg")).toHaveClass("rtl:-scale-x-100");
  });

  it("the whole group: only Cashu or Lightning, no Send, and the request goes to the group on the chosen rail and network", async () => {
    const { user, engine } = composer();
    engine.on("requestGroupPayment", () => ({ paymentId: "g1" }));
    await user.click(screen.getByTestId("group-pay-everyone"));
    expect(screen.getByTestId("payment-composer")).toHaveTextContent("with the group");
    // A group's sheet has the network tabs too.
    await user.click(screen.getByTestId("payment-tab-testnet"));
    expect(screen.getByTestId("payment-card-arkade-testnet")).toHaveAttribute("title", "Ark cannot be used here");
    await user.click(screen.getByTestId("payment-tab-mainnet"));
    // Choosing a card turns it over.
    await user.click(screen.getByTestId("payment-card-lightning-mainnet"));
    await user.type(screen.getByTestId("payment-amount"), "10");
    expect(screen.getByTestId("payment-send")).toBeDisabled();
    expect(screen.getByText(/one Lightning invoice\. Any member may pay it, once/)).toBeInTheDocument();
    await user.click(screen.getByTestId("payment-request"));
    expect(engine.callsTo("requestGroupPayment")).toEqual([expect.objectContaining({ groupId: "group-1", amount: 10, rail: "lightning", network: "mainnet" })]);
  });

  it("the whole group: a request made on a Testnet card asks the group for test sats", async () => {
    // Cashu on both networks: each card asks on its own.
    const { user, engine } = composer({ wallet: everyWallet({ mints: [mint(REAL_MINT, 500), mint(TEST_MINT, 500)], balance: 500 }) });
    engine.on("requestGroupPayment", () => ({ paymentId: "g1" }));
    await user.click(screen.getByTestId("group-pay-everyone"));
    await user.click(screen.getByTestId("payment-tab-testnet"));
    await user.click(screen.getByTestId("payment-card-cashu-testnet"));
    await user.type(screen.getByTestId("payment-amount"), "10");
    await user.click(screen.getByTestId("payment-request"));
    expect(engine.callsTo("requestGroupPayment")).toEqual([expect.objectContaining({ groupId: "group-1", amount: 10, rail: "cashu", network: "testnet" })]);
  });

  it("says what the engine refused", async () => {
    const { user, engine } = composer();
    engine.on("requestGroupPayment", () => { throw new Error("Nobody else is in the group yet"); });
    await user.click(screen.getByTestId("group-pay-everyone"));
    await user.click(screen.getByTestId("payment-use"));
    await user.type(screen.getByTestId("payment-amount"), "10");
    await user.click(screen.getByTestId("payment-request"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nobody else is in the group yet");
  });
});

const note = (patch: Partial<GroupPayNote> = {}): GroupPayNote => ({ id: "req-1", kind: "request", from: BOB, to: ALICE, amount: "21", unit: "sat", decimals: 0, rail: "cashu", test: true, memo: "tacos", createdAt: 1_700_000_000_000, state: "open", ...patch });
const line = (patch: Partial<StoredMessage>): StoredMessage => ({ linkId: "group:group-1", id: "m", text: "", sender: "peer", timestamp: 1_700_000_000_000, via: "datalink", ...patch });

function openGroup(history: StoredMessage[], state: StatePatch = {}) {
  fakeEngine.on("groupMessages", () => history).on("updateSettings", () => undefined);
  fakeEngine.update({ groups: [group()], edges, wallet: everyWallet(), ...state });
  return renderApp(<Routes><Route path="/group/:groupId" element={<GroupChat />} /></Routes>, { route: "/group/group-1" });
}

describe("GroupChat: payments in the timeline", () => {
  it("a payment between two others is a note: who asked whom, how much, how it stands, and nothing to pay with", async () => {
    openGroup([line({ id: "gpay:req-1", groupPay: note(), member: ALICE })]);
    const shown = await screen.findByTestId("group-pay-note");
    expect(within(shown).getByTestId("group-pay-note-title")).toHaveTextContent("\u2068Alice\u2069 asked \u2068Bob\u2069");
    expect(shown).toHaveTextContent("21 test sats");
    expect(shown).toHaveTextContent("tacos");
    expect(shown).toHaveAttribute("data-state", "open");
    expect(within(shown).queryByRole("button")).not.toBeInTheDocument();
  });

  it("follows the note: claimed, then paid", async () => {
    const view = openGroup([line({ id: "gpay:req-1", groupPay: note({ claims: [BOB] }) })]);
    expect(await screen.findByTestId("group-pay-note-state")).toHaveTextContent("\u2068Bob\u2069 says they paid · waiting for \u2068Alice\u2069's wallet");
    act(() => view.engine.messages("group:group-1", [line({ id: "gpay:req-1", groupPay: note({ state: "paid", by: BOB }) })]));
    expect(screen.getByTestId("group-pay-note")).toHaveAttribute("data-state", "paid");
    expect(screen.getByTestId("group-pay-note-state")).toHaveTextContent("Paid");
  });

  it("a note that moves on while the group is open is said to a screen reader, once, in the group's words", async () => {
    const view = openGroup([line({ id: "gpay:req-1", groupPay: note() })]);
    await screen.findByTestId("group-pay-note");
    expect(screen.getByTestId("chat-announcement")).toHaveTextContent("");
    act(() => view.engine.messages("group:group-1", [line({ id: "gpay:req-1", groupPay: note({ state: "sent", claims: [BOB] }) })]));
    expect(screen.getByTestId("chat-announcement")).toHaveTextContent(/^\u2068Alice\u2069 asked \u2068Bob\u2069 · 21 test sats · \u2068Bob\u2069 says they paid · waiting for \u2068Alice\u2069's wallet$/);
  });

  it("my own request shows its bubble, captioned once; its note is not shown twice", async () => {
    const payments = { "req-1": paymentView({ id: "req-1", linkId: "edge-a", kind: "request", direction: "out", amount: 21, state: "pending", mints: ["https://mint.example.com"] }),
      "pay-1": paymentView({ id: "pay-1", linkId: "edge-a", kind: "payment", direction: "in", amount: 21, requestId: "req-1", state: "settled" }) };
    openGroup([
      line({ id: "edge-a:me_1", sender: "me", paymentId: "req-1", text: "⚡ Requested 21 sats" }),
      line({ id: "edge-a:peer_2", paymentId: "pay-1", member: ALICE, text: "⚡ 21 sats" }),
      line({ id: "gpay:req-1", groupPay: note({ from: ALICE, to: ME, state: "paid", by: ALICE }) }),
    ], { payments });
    expect(await screen.findAllByTestId("payment-bubble")).toHaveLength(2);
    expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("group-pay-caption")).toHaveLength(1);
    expect(screen.getByTestId("group-pay-caption")).toHaveTextContent("You asked \u2068Alice\u2069 · Paid");
  });

  const long = "W".repeat(64);
  const longAlice = () => [group({ members: members.map((m) => m.key === ALICE ? { ...m, nick: long } : m) })];
  const wraps = (el: HTMLElement) => expect(el.className).toContain("[overflow-wrap:anywhere]");

  it("a member's name of one long word breaks inside the note, not past it", async () => {
    openGroup([line({ id: "gpay:req-1", groupPay: note({ claims: [ALICE] }) })], { groups: longAlice() });
    const shown = await screen.findByTestId("group-pay-note");
    expect(within(shown).getByTestId("group-pay-note-title")).toHaveTextContent(`\u2068${long}\u2069 asked \u2068Bob\u2069`);
    wraps(within(shown).getByTestId("group-pay-note-title"));
    expect(within(shown).getByTestId("group-pay-note-state")).toHaveTextContent(long);
    wraps(within(shown).getByTestId("group-pay-note-state"));
  });

  it("a member's name of one long word breaks inside the caption under my bubble, not past it", async () => {
    const groups = longAlice();
    const payments = { "req-1": paymentView({ id: "req-1", linkId: "edge-a", kind: "request", direction: "out", amount: 21, state: "pending", mints: ["https://mint.example.com"] }) };
    openGroup([
      line({ id: "edge-a:me_1", sender: "me", paymentId: "req-1", text: "⚡ Requested 21 sats" }),
      line({ id: "gpay:req-1", groupPay: note({ from: ALICE, to: ME }) }),
    ], { payments, groups });
    const caption = await screen.findByTestId("group-pay-caption");
    expect(caption).toHaveTextContent(`You asked \u2068${long}\u2069`);
    wraps(caption);
  });

  it("my own request paid while the group is open is said once, as its bubble says it, not again for its hidden note", async () => {
    const request = (state: "pending" | "settled") => ({ "req-1": paymentView({ id: "req-1", linkId: "edge-a", kind: "request", direction: "out", amount: 21, state, mints: ["https://mint.example.com"] }) });
    const mine = line({ id: "edge-a:me_1", sender: "me", paymentId: "req-1", text: "⚡ Requested 21 sats" });
    const view = openGroup([mine, line({ id: "gpay:req-1", groupPay: note({ from: ALICE, to: ME }) })], { payments: request("pending") });
    await screen.findByTestId("payment-bubble");
    expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
    const region = screen.getByTestId("chat-announcement");
    const heard: string[] = [];
    const listen = new MutationObserver(() => { if (region.textContent) heard.push(region.textContent); });
    listen.observe(region, { childList: true, characterData: true, subtree: true });
    act(() => {
      fakeEngine.update({ payments: request("settled") });
      view.engine.messages("group:group-1", [mine, line({ id: "gpay:req-1", groupPay: note({ from: ALICE, to: ME, state: "paid", by: ALICE }) })]);
    });
    expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
    // A second line would wait for the first to clear.
    await act(() => new Promise(done => setTimeout(done, ANNOUNCE_CLEAR_MS + 200)));
    listen.disconnect();
    expect(heard).toEqual([expect.stringMatching(/Paid$/)]);
  });

  it("the hidden note of my own request arriving while the group is open is not read out as a message", async () => {
    const payments = { "req-1": paymentView({ id: "req-1", linkId: "edge-a", kind: "request", direction: "out", amount: 21, state: "pending", mints: ["https://mint.example.com"] }) };
    const mine = line({ id: "edge-a:me_1", sender: "me", paymentId: "req-1", text: "⚡ Requested 21 sats" });
    const view = openGroup([mine], { payments });
    await screen.findByTestId("payment-bubble");
    const region = screen.getByTestId("chat-announcement");
    const heard: string[] = [];
    const listen = new MutationObserver(() => { if (region.textContent) heard.push(region.textContent); });
    listen.observe(region, { childList: true, characterData: true, subtree: true });
    act(() => view.engine.messages("group:group-1", [mine, line({ id: "gpay:req-1", text: "⚡ Requested 21 sats", groupPay: note({ from: ALICE, to: ME }) })]));
    expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
    // Past the window a line would be said; it is looked for before it clears (one act would batch both away).
    await act(() => new Promise(done => setTimeout(done, ANNOUNCE_WINDOW_MS + 200)));
    await act(() => new Promise(done => setTimeout(done, ANNOUNCE_CLEAR_MS + 200)));
    listen.disconnect();
    expect(heard).toEqual([]);
  });

  it("a member reusing another's request id never borrows its caption: each note captions its own member's bubble only", async () => {
    // Bob's copy arrived first and kept the id; Alice's real request is kept beside it (the engine's alias).
    const payments = {
      "req-9": paymentView({ id: "req-9", linkId: "edge-b", kind: "request", direction: "in", amount: 500, state: "pending", mints: ["https://mint.example.com"] }),
      "req-9.edge-a": paymentView({ id: "req-9.edge-a", linkId: "edge-a", kind: "request", direction: "in", amount: 21, state: "pending", mints: ["https://mint.example.com"] }),
    };
    openGroup([
      line({ id: "edge-b:peer_1", paymentId: "req-9", member: BOB, text: "⚡ Requested 500 sats" }),
      line({ id: "edge-a:peer_2", paymentId: "req-9.edge-a", member: ALICE, text: "⚡ Requested 21 sats" }),
      line({ id: "gpay:req-9", groupPay: note({ id: "req-9", from: "*", to: ALICE }) }),
    ], { payments });
    const rows = await screen.findAllByTestId("group-payment");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).queryByTestId("group-pay-caption")).not.toBeInTheDocument();
    expect(within(rows[1]).getByTestId("group-pay-caption")).toHaveTextContent("\u2068Alice\u2069 asked the group");
    expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
  });

  it("the copy alone never hides the real request's note: it stays a line of its own", async () => {
    const payments = { "req-9": paymentView({ id: "req-9", linkId: "edge-b", kind: "request", direction: "in", amount: 500, state: "pending", mints: ["https://mint.example.com"] }) };
    openGroup([
      line({ id: "edge-b:peer_1", paymentId: "req-9", member: BOB, text: "⚡ Requested 500 sats" }),
      line({ id: "gpay:req-9", groupPay: note({ id: "req-9", from: "*", to: ALICE }) }),
    ], { payments });
    await screen.findByTestId("group-payment");
    const shown = screen.getAllByTestId("group-pay-note").filter((n) => n.dataset.id === "req-9");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toHaveTextContent("\u2068Alice\u2069 asked the group");
    expect(within(screen.getByTestId("group-payment")).queryByTestId("group-pay-caption")).not.toBeInTheDocument();
  });

  it("my payment of a member's request under another member's note id never hides that note; one of the request it pays is said once", async () => {
    const paying = (linkId: string) => ({ "pay-7": paymentView({ id: "pay-7", linkId, kind: "payment", direction: "out", amount: 500, requestId: "req-1", state: "settled" }) });
    const history = (linkId: string) => [
      line({ id: `${linkId}:me_3`, sender: "me", paymentId: "pay-7", text: "⚡ 500 sats" }),
      line({ id: "gpay:req-1", groupPay: note({ from: "*", to: ALICE }) }),
    ];
    // Bob asked me under the id of Alice's request to the group: both lines show.
    const view = openGroup(history("edge-b"), { payments: paying("edge-b") });
    await screen.findByTestId("group-payment");
    expect(screen.getByTestId("group-pay-note")).toHaveTextContent("\u2068Alice\u2069 asked the group");
    view.unmount();
    // Alice's own request, paid over her edge: her note is said by my bubble.
    openGroup(history("edge-a"), { payments: paying("edge-a") });
    await screen.findByTestId("group-payment");
    expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
  });

  // Removed and invited back, I hold a new member key: the notes from before name the one I held then (`myFormerKeys`).
  describe("my payments from before I was invited back", () => {
    const OLD = "old".padEnd(52, "y"), GONE = "gone".padEnd(52, "y");
    const back = { groups: [group({ myFormerKeys: [OLD] })] };

    it("my request's bubble is captioned once, in my words, and its note is not shown again", async () => {
      const payments = { "req-1": paymentView({ id: "req-1", linkId: "edge-old", kind: "request", direction: "out", amount: 21, state: "settled", mints: ["https://mint.example.com"] }) };
      openGroup([
        line({ id: "edge-old:me_1", sender: "me", member: OLD, paymentId: "req-1", text: "⚡ Requested 21 sats" }),
        line({ id: "gpay:req-1", groupPay: note({ from: ALICE, to: OLD, state: "paid", by: ALICE }) }),
      ], { payments, ...back });
      await screen.findByTestId("payment-bubble");
      expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
      expect(screen.getByTestId("group-pay-caption")).toHaveTextContent("You asked ⁨Alice⁩ · Paid");
    });

    it("back before the engine kept my keys: the key my own bubble is under is mine, in its caption too", async () => {
      const payments = { "req-1": paymentView({ id: "req-1", linkId: "edge-old", kind: "request", direction: "out", amount: 21, state: "settled", mints: ["https://mint.example.com"] }) };
      openGroup([
        line({ id: "edge-old:me_1", sender: "me", member: OLD, paymentId: "req-1", text: "⚡ Requested 21 sats" }),
        line({ id: "gpay:req-1", groupPay: note({ from: ALICE, to: OLD, state: "paid", by: ALICE }) }),
      ], { payments });
      await screen.findByTestId("payment-bubble");
      expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
      expect(screen.getByTestId("group-pay-caption")).toHaveTextContent(/^You asked ⁨Alice⁩ · Paid$/);
    });

    it("back before the engine kept my keys: a note about me then says you, my own line under that key saying it was mine", async () => {
      openGroup([
        line({ id: "old-text", sender: "me", member: OLD, text: "hi" }),
        line({ id: "gpay:req-1", groupPay: note({ from: OLD, to: ALICE, claims: [OLD], state: "sent" }) }),
      ]);
      const shown = await screen.findByTestId("group-pay-note");
      expect(within(shown).getByTestId("group-pay-note-title")).toHaveTextContent(/^⁨Alice⁩ asked you$/);
      expect(within(shown).getByTestId("group-pay-note-state")).toHaveTextContent(/^You paid · waiting for ⁨Alice⁩'s wallet$/);
    });

    it("a member's request bubble under my old note's id is not captioned by it, nor does it hide it", async () => {
      const payments = { "req-1": paymentView({ id: "req-1", linkId: "edge-b", kind: "request", direction: "in", amount: 21, state: "pending", mints: ["https://mint.example.com"] }) };
      openGroup([
        line({ id: "gpay:req-1", groupPay: note({ from: "*", to: OLD, state: "open" }) }),
        line({ id: "edge-b:peer_1", sender: "peer", member: BOB, paymentId: "req-1", text: "⚡ Requested 21 sats" }),
      ], { payments, ...back });
      await screen.findByTestId("group-payment");
      expect(screen.getByTestId("group-pay-note")).toBeInTheDocument();
      expect(screen.queryByTestId("group-pay-caption")).not.toBeInTheDocument();
    });

    it("the words alone, with no page to name my keys, take the ones the engine kept", () => {
      const view = group({ myFormerKeys: [OLD] });
      expect(groupPayTitle(note({ from: ALICE, to: OLD }), view)).toBe("You asked ⁨Alice⁩");
      expect(groupPayStatus(note({ from: OLD, to: ALICE, claims: [OLD], state: "sent" }), view).text).toBe("You paid · waiting for ⁨Alice⁩'s wallet");
    });

    it("my payment of a member's request then is said once, by its bubble", async () => {
      const payments = { "pay-7": paymentView({ id: "pay-7", linkId: "edge-a", kind: "payment", direction: "out", amount: 21, requestId: "req-1", state: "settled" }) };
      openGroup([
        line({ id: "edge-a:me_3", sender: "me", member: OLD, paymentId: "pay-7", text: "⚡ 21 sats" }),
        line({ id: "gpay:req-1", groupPay: note({ from: OLD, to: ALICE, state: "paid", by: OLD }) }),
      ], { payments, ...back });
      await screen.findByTestId("group-payment");
      expect(screen.queryByTestId("group-pay-note")).not.toBeInTheDocument();
    });

    it("a note about me then says you; one about another member gone since still says a former member", async () => {
      openGroup([
        line({ id: "gpay:req-1", groupPay: note({ from: OLD, to: ALICE, claims: [OLD], state: "sent" }) }),
        line({ id: "gpay:req-2", groupPay: note({ id: "req-2", from: GONE, to: ALICE }) }),
      ], back);
      const [mine, theirs] = await screen.findAllByTestId("group-pay-note");
      expect(within(mine).getByTestId("group-pay-note-title")).toHaveTextContent(/^⁨Alice⁩ asked you$/);
      expect(within(mine).getByTestId("group-pay-note-state")).toHaveTextContent(/^You paid · waiting for ⁨Alice⁩'s wallet$/);
      expect(within(theirs).getByTestId("group-pay-note-title")).toHaveTextContent(/^⁨Alice⁩ asked a former member$/);
    });
  });

  // A 1:1 chat's payment sheet takes the focus to its first card and, on Escape, gives it to the message field: the
  // group's whom-to-pay list left it on the + behind its backdrop, and Escape from the list dropped it to the page.
  it("+ → Payment by keyboard: the focus goes to the first member who can be paid, and Escape gives it to the message field", async () => {
    const view = openGroup([]);
    act(() => screen.getByTestId("composer-more").focus());
    await view.user.keyboard("{Enter}");
    act(() => screen.getByTestId("payment-button").focus());
    await view.user.keyboard("{Enter}");
    expect(document.activeElement).toBe(screen.getAllByTestId("group-pay-recipient")[0]);
    await view.user.keyboard("{Escape}");
    expect(screen.queryByTestId("group-pay-recipients")).toBeNull();
    expect(document.activeElement).toBe(view.container.querySelector(".composer-textarea"));
  });

  // On a touch screen the message field would bring the keyboard up: the + takes it, as a conversion's Cancel gives it.
  it("on a touch screen, Escape from the whom-to-pay list gives the focus to the +, no field", async () => {
    const matchMedia = window.matchMedia.bind(window);
    const media = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => query === "(any-pointer: coarse)" || query === "(any-pointer: fine)"
      ? ({ ...matchMedia(query), matches: query === "(any-pointer: coarse)" } as MediaQueryList) : matchMedia(query));
    const fields: string[] = [];
    const seen = (e: FocusEvent) => { const tag = (e.target as HTMLElement).tagName; if (tag === "TEXTAREA" || tag === "INPUT") fields.push(tag); };
    try {
      const view = openGroup([]);
      await view.user.click(screen.getByTestId("composer-more"));
      await view.user.click(screen.getByTestId("payment-button"));
      document.addEventListener("focusin", seen);
      await view.user.keyboard("{Escape}");
      expect(screen.queryByTestId("group-pay-recipients")).toBeNull();
      expect(screen.getByTestId("composer-more")).toHaveFocus();
      expect(fields).toEqual([]);
    } finally { document.removeEventListener("focusin", seen); media.mockRestore(); }
  });

  it("+ → Payment opens whom-to-pay; with nobody else in the group it says so", async () => {
    const view = openGroup([]);
    await view.user.click(screen.getByTestId("composer-more"));
    // A group offers what groups carry: payments, escrow contracts (WISP 208) and files (WISP 503), not identities.
    expect(screen.getAllByRole("button").filter((b) => b.hasAttribute("data-menu-item")).map((b) => b.dataset.action)).toEqual(["payment", "escrow", "document", "media"]);
    await view.user.click(screen.getByTestId("payment-button"));
    expect(screen.getByTestId("group-pay-recipients")).toBeInTheDocument();
    act(() => view.engine.update({ groups: [group({ members: [members[0]] })] }));
    await view.user.click(screen.getByTestId("composer-more"));
    expect(screen.getByTestId("payment-button")).toBeDisabled();
    expect(screen.getByTestId("payment-button")).toHaveAttribute("title", "Nobody else is in the group yet");
    expect(screen.getByTestId("payment-button")).toHaveTextContent("Nobody else is in the group yet");
  });
});

describe("what a note says", () => {
  const g = group();
  it.each<[string, Partial<GroupPayNote>, string, string]>([
    ["a request to one member", {}, "Alice asked Bob", "Waiting for payment"],
    ["a request to the group, paid by someone", { from: "*", state: "paid", by: CAROL }, "Alice asked the group", "Paid by Carol"],
    ["a request to the group, paid by me", { from: "*", state: "paid", by: ME }, "Alice asked the group", "Paid by you"],
    ["a request to the group, paid through an invoice nobody claimed", { from: "*", state: "paid" }, "Alice asked the group", "Paid"],
    ["a request to the group, paid through an invoice, with a name an older app kept", { from: "*", rail: "lightning", state: "paid", by: CAROL }, "Alice asked the group", "Paid"],
    ["an ask answered: the payer started it", { ask: true, from: BOB }, "Bob is paying Alice", "Waiting for payment"],
    ["two members say they paid", { from: "*", claims: [BOB, CAROL] }, "Alice asked the group", "Bob, Carol paid · waiting for Alice's wallet"],
    ["a closed request", { state: "closed" }, "Alice asked Bob", "Closed"],
    ["a payment on its way", { kind: "payment", from: BOB, to: ALICE, state: "sent" }, "Bob sent Alice", "Sent · waiting for Alice"],
    ["a payment taken back", { kind: "payment", from: BOB, to: ALICE, state: "closed" }, "Bob sent Alice", "Taken back"],
    ["someone who left", { to: "gone".padEnd(52, "y") }, "A former member asked Bob", "Waiting for payment"],
  ])("%s", (_, patch, title, status) => {
    // Each member's name isolated, as the app says it (groupPayNamesIsolated.test.tsx); the table names them plainly.
    const marked = (line: string) => line.replace(/Alice|Bob|Carol/g, name => `\u2068${name}\u2069`);
    expect(groupPayTitle(note(patch), g)).toBe(marked(title));
    expect(groupPayStatus(note(patch), g).text).toBe(marked(status));
  });
});
