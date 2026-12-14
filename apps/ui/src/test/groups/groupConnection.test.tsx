import { act, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GroupEdgeView, GroupMemberView, GroupView } from "@ghostly/browser/shared/types";
import { GroupConnection } from "../../components/GroupConnection";
import { edgeLabel } from "../../lib/groups";
import { GroupMembersDialog } from "../../components/GroupMembersDialog";
import { groupView, type StatePatch } from "../fakeEngine";
import { renderApp } from "../render";
import { everythingOnScreen } from "../onScreen";

// covers: groups.connection, groups.connection.auto-reconnect, transport.indicator

const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y"), BOB = "bob".padEnd(52, "y"), CAROL = "carol".padEnd(52, "y");
const NOW = Date.now();
const edge = (patch: Partial<GroupEdgeView> = {}): GroupEdgeView => ({ linkId: "edge-1", state: "open", transport: "webrtc/1", lastSeenAt: NOW, ...patch });
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: false, missing: 0, ...patch });
const me = member({ key: ME, me: true, online: true });
const alice = (e?: Partial<GroupEdgeView>) => member({ key: ALICE, nick: "Alice", role: "admin", online: e?.state === undefined || e.state === "open", edge: edge({ linkId: "edge-a", ...e }) });
const bob = (e?: Partial<GroupEdgeView>) => member({ key: BOB, nick: "Bob", online: e?.state === undefined || e.state === "open", edge: edge({ linkId: "edge-b", ...e }) });
const active = (members: GroupMemberView[]) => groupView({ status: "active", epoch: 1, members });

function render(group: GroupView, state: StatePatch = {}) {
  const view = renderApp(<GroupConnection group={group} />);
  act(() => view.engine.update({ groups: [group], ...state }));
  return view;
}
/** Renders it with the popover open, as a click on the header leaves it. */
async function open(group: GroupView, state: StatePatch = {}) {
  const view = render(group, state);
  await view.user.click(screen.getByTestId("group-connection-options"));
  return view;
}

/** What the header says, in the three places it says it. */
function header() {
  const trigger = screen.getByTestId("group-connection-options");
  return {
    kind: trigger.dataset.state,
    name: trigger.getAttribute("aria-label")!.replace("Group connection: ", ""),
    popover: screen.getByTestId("group-connection-state").textContent,
    // The label, without the line on what carries the group.
    tooltip: screen.getByTestId("group-connection-tooltip").textContent!.replace(screen.queryByTestId("group-connection-tooltip-detail")?.textContent ?? "", ""),
    dot: [...(within(trigger).queryByTestId("group-connection-dot")?.classList ?? [])].find(c => c.startsWith("bg-")) ?? null,
  };
}
const rows = () => screen.getAllByTestId("group-connection-member").map(row => ({
  key: row.dataset.key, state: row.dataset.state, status: within(row).getByTestId("group-connection-member-status").textContent,
}));

describe("GroupConnection: over what the group is live", () => {
  it.each<[string, GroupMemberView[], string | undefined, string | undefined]>([
    ["everyone over WebRTC", [me, alice(), bob()], "2 of 2 live over WebRTC", "webrtc/1"],
    ["some over WebRTC", [me, alice(), bob({ state: "waiting", transport: undefined })], "1 of 2 live over WebRTC", "webrtc/1"],
    ["edges over different transports", [me, alice(), bob({ transport: "iroh/1" }), member({ key: CAROL, edge: edge({ linkId: "edge-c", transport: "iroh/1" }) })], "3 of 3 live · 2 Iroh, 1 WebRTC", undefined],
    ["nobody live", [me, alice({ state: "waiting" }), bob({ state: "waiting" })], undefined, undefined],
  ])("%s", async (_, members, line, transport) => {
    await open(active(members));
    const trigger = screen.getByTestId("group-connection-options");
    if (line) {
      expect(screen.getByTestId("group-connection-tooltip-detail")).toHaveTextContent(line);
      expect(screen.getByTestId("group-connection-transports")).toHaveTextContent(line);
    } else expect(screen.queryByTestId("group-connection-transports")).not.toBeInTheDocument();
    if (transport) {
      expect(trigger).toHaveAttribute("data-transport", transport);
      expect(trigger.querySelector("[data-transport-icon]")).toHaveAttribute("data-transport-icon", transport);
    } else expect(trigger).not.toHaveAttribute("data-transport");
  });
});

describe("GroupConnection: the header sums up the mesh", () => {
  it.each<[string, GroupMemberView[], StatePatch, { kind: string; label: string; dot: string | null }]>([
    ["every other member reachable", [me, alice(), bob()], {}, { kind: "connected", label: "2 of 2 reachable", dot: "bg-accent" }],
    ["some reachable, not all", [me, alice(), bob({ state: "waiting", transport: undefined, lastSeenAt: 0 })], {}, { kind: "partial", label: "1 of 2 reachable", dot: "bg-amber-500" }],
    ["nobody reachable, one edge failed", [me, alice({ state: "error", error: "ICE failed" }), bob({ state: "waiting" })], {}, { kind: "failure", label: "Nobody reachable", dot: "bg-danger" }],
    ["nobody reachable yet, one connecting", [me, alice({ state: "connecting" }), bob({ state: "waiting" })], {}, { kind: "waiting", label: "Connecting to members…", dot: "bg-text-muted" }],
    ["nobody reachable, nobody around", [me, alice({ state: "waiting" }), bob({ state: "waiting" })], {}, { kind: "waiting", label: "Nobody reachable", dot: "bg-text-muted" }],
    ["alone in the group", [me], {}, { kind: "waiting", label: "Only you so far", dot: "bg-text-muted" }],
    ["this device offline", [me, alice(), bob()], { settings: { online: false } }, { kind: "offline", label: "Offline", dot: null }],
    // An app with no transport for a group's links (no WebRTC, no native transport). Not "Connecting…" forever.
    ["an app with no transport for group links", [me, alice({ state: "connecting" }), bob({ state: "waiting" })], { transport: { protocol: "webrtc/1", relays: [], webrtc: false, groupLinks: false } }, { kind: "failure", label: "Groups can't connect from this app yet", dot: "bg-danger" }],
    ["an app with no transport for group links, alone in the group", [me], { transport: { protocol: "webrtc/1", relays: [], webrtc: false, groupLinks: false } }, { kind: "waiting", label: "Only you so far", dot: "bg-text-muted" }],
    // Ghostly Desktop on Linux: no WebRTC, but Iroh and HyperDHT carry its group links (WISP 902 § Transports).
    ["an app with no WebRTC but native transports", [me, alice({ state: "connecting" }), bob({ state: "waiting" })], { transport: { protocol: "webrtc/1", relays: [], webrtc: false } }, { kind: "waiting", label: "Connecting to members…", dot: "bg-text-muted" }],
    // A group past 16 members runs on hubs: a member reached through one is reachable, as the header line counts it.
    ["a member reached through a hub", [me, alice(), member({ key: BOB, nick: "Bob", online: true, viaHub: true, edge: edge({ linkId: "edge-b", state: "waiting", lastSeenAt: 0 }) })], {}, { kind: "connected", label: "2 of 2 reachable", dot: "bg-accent" }],
    ["only members reached through a hub", [me, member({ key: ALICE, online: true, viaHub: true }), member({ key: BOB, online: true, viaHub: true })], {}, { kind: "connected", label: "2 of 2 reachable", dot: "bg-accent" }],
    ["an app with no WebRTC, a member live over Iroh", [me, alice({ transport: "iroh/1" }), bob({ transport: "iroh/1" })], { transport: { protocol: "webrtc/1", relays: [], webrtc: false } }, { kind: "connected", label: "2 of 2 reachable", dot: "bg-accent" }],
    // Edges that dropped and that the app dials again by itself say so, rather than "Nobody reachable" and a button.
    ["one member dropped, the app reconnecting by itself", [me, alice({ state: "waiting", reconnecting: true }), bob({ state: "waiting" })], {}, { kind: "waiting", label: "Reconnecting…", dot: "bg-text-muted" }],
    ["two members dropped, reconnecting", [me, alice({ state: "waiting", reconnecting: true, attempt: 2 }), bob({ state: "connecting", reconnecting: true })], {}, { kind: "waiting", label: "Reconnecting to 2 members…", dot: "bg-text-muted" }],
    ["a session dropped, reconnecting", [me, alice({ state: "error", error: "Session receive queue full", cause: "session", reconnecting: true }), bob({ state: "waiting" })], {}, { kind: "waiting", label: "Reconnecting…", dot: "bg-text-muted" }],
    ["some reachable, one reconnecting", [me, alice(), bob({ state: "waiting", transport: undefined, reconnecting: true })], {}, { kind: "partial", label: "1 of 2 reachable · Reconnecting…", dot: "bg-amber-500" }],
    ["this device offline, a member reconnecting", [me, alice({ state: "waiting", reconnecting: true })], { settings: { online: false } }, { kind: "offline", label: "Offline", dot: null }],
  ])("%s", async (_, members, state, want) => {
    await open(active(members), state);
    expect(header()).toEqual({ kind: want.kind, name: want.label, popover: want.label, tooltip: want.label, dot: want.dot });
  });
});

describe("GroupConnection: a device with no network", () => {
  it("says Offline, not that nobody is reachable", async () => {
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await open(active([me, alice({ state: "error", error: "ICE failed" }), bob({ state: "waiting" })]));
    expect(header()).toEqual({ kind: "offline", name: "Offline", popover: "Offline", tooltip: "Offline", dot: null });
  });
});

describe("GroupConnection: the popover lists every member's edge", () => {
  it("names each member with what carries their edge, or since when they are away; never me", async () => {
    await open(active([me, alice(), bob({ state: "waiting", transport: undefined, lastSeenAt: NOW - 5 * 60_000 }),
      member({ key: CAROL, nick: "Carol", edge: edge({ linkId: "edge-c", state: "error", transport: undefined, lastSeenAt: 0, error: "The member's key did not match" }) }),
      member({ key: "dave".padEnd(52, "y"), nick: "Dave" })]));
    expect(rows()).toEqual([
      { key: ALICE, state: "open", status: "Connected · WebRTC" },
      { key: BOB, state: "waiting", status: "Not reachable · last seen 5 min ago" },
      { key: CAROL, state: "error", status: "Connection issue · not seen yet" },
      { key: "dave".padEnd(52, "y"), state: "none", status: "No connection yet" },
    ]);
    // A failure says why, where it happened, in a few words: never the engine's English.
    expect(within(screen.getAllByTestId("group-connection-member")[2]).getByTestId("group-connection-member-why")).toHaveTextContent("Couldn't connect");
    expect(screen.queryByText("The member's key did not match")).toBeNull();
    // Honest about transports: WebRTC, and Iroh or HyperDHT with a member that has no WebRTC; no DHT-only delivery.
    expect(screen.getByTestId("group-connection-note")).toHaveTextContent("DHT-only delivery is not offered in groups yet");
  });

  it("keeps since when a member is away current while it stays open, with no state from the engine", async () => {
    everythingOnScreen();
    vi.useFakeTimers({ shouldAdvanceTime: true, now: NOW });
    try {
      await open(active([me, alice(), bob({ state: "waiting", transport: undefined, lastSeenAt: NOW - 5 * 60_000 })]));
      expect(rows()[1].status).toBe("Not reachable · last seen 5 min ago");
      await act(() => vi.advanceTimersByTimeAsync(2 * 60_000));
      expect(rows()[1].status).toBe("Not reachable · last seen 7 min ago");
    } finally { vi.useRealTimers(); }
  });

  it("gives a member's name its own direction, so in a right-to-left app a long English name is cut at its end", async () => {
    const name = "Hermes Two with a much longer display name";
    await open(active([me, alice(), member({ key: BOB, nick: name, edge: edge({ linkId: "edge-b" }) })]));
    expect(screen.getByText(name)).toHaveAttribute("dir", "auto");
    expect(screen.getByText("Alice")).toHaveAttribute("dir", "auto");
  });

  it("says why a member failed in short words, never the relays' addresses or the engine's errors (a phone, 2026-10-07)", async () => {
    const relays = "Could not publish connection details: Publish failed on every relay: Error: https://pkarr.example.test responded 500; Error: https://pkarr.other.test is left alone after failing. Retrying in 60 s.";
    const phone = "Could not publish discovery: Publish failed on every relay: DiscoveryBudgetError: Discovery request budget reached; retry shortly; Error: https://pkarr.pubky.app is left alone after failing; asked again in 52 s";
    const view = await open(active([me,
      alice({ state: "error", error: relays, cause: "relays", lastSeenAt: NOW - 3_600_000 }),
      bob({ state: "error", error: "Session receive queue full", cause: "session", lastSeenAt: NOW - 3_600_000 }),
      member({ key: CAROL, nick: "Carol", edge: edge({ linkId: "edge-c", state: "error", error: "Could not publish discovery: Publish failed on every relay: x" }) }),
      member({ key: "dave".padEnd(52, "y"), nick: "Dave", edge: edge({ linkId: "edge-d", state: "error", error: phone, cause: "relays" }) }),
      member({ key: "erin".padEnd(52, "y"), nick: "Erin", edge: edge({ linkId: "edge-e", state: "error", error: "Session frame too large", cause: "other" }) })]));
    const why = screen.getAllByTestId("group-connection-member-why");
    expect(why.map(line => [line.dataset.cause, line.textContent, line.querySelector("[data-tone]")?.getAttribute("data-tone")])).toEqual([
      ["relays", "Can't reach the relays" + "Trying again. Check your connection.", "error"],
      // A session dropped is dialled again by itself: a wait, not red.
      ["session", "Connection dropped" + "Trying again…", "wait"],
      // An engine that does not say the cause yet: the generic words, still not its English.
      ["other", "Couldn't connect", "error"],
      // The relays' budget and a relay cooling down: a wait, with the soonest retry.
      ["relays", "Waiting for the relays" + "Retrying in 52 s", "wait"],
      // A frame that breaks the protocol is no drop to wait past.
      ["other", "Couldn't connect", "error"],
    ]);
    expect(screen.getByTestId("group-connection")).not.toHaveTextContent(/https?:|pkarr|Session (?:receive|frame)|DiscoveryBudgetError/);
    // The engine's English is there for whoever asks: behind the ⓘ, with a way to copy it.
    await view.user.click(within(why[3]).getByTestId("group-connection-member-problem-info"));
    expect(within(why[3]).getByTestId("group-connection-member-problem-details")).toHaveTextContent(phone);
  });

  it("draws a member's red cause in danger's ink, which reads on the member's row in a dark theme (danger's own red was 3.8:1 there)", async () => {
    await open(active([me, alice({ state: "error", error: "ICE failed", cause: "other" }), bob({ state: "error", error: "Session receive queue full", cause: "session" })]));
    const [failed, waiting] = screen.getAllByTestId("group-connection-member-problem");
    expect(failed).toHaveAttribute("data-tone", "error");
    expect(failed).toHaveClass("text-danger-ink");
    expect(failed).not.toHaveClass("text-danger");
    // A wait stays grey: never red, in either ink.
    expect(waiting).toHaveAttribute("data-tone", "wait");
    expect(waiting).not.toHaveClass("text-danger-ink");
  });

  it("follows the group it is handed: a member coming back turns reachable, one going away turns the header partial", async () => {
    const view = await open(active([me, alice(), bob({ state: "waiting", lastSeenAt: 0 })]));
    expect(header().kind).toBe("partial");
    view.rerender(<GroupConnection group={active([me, alice(), bob()])} />);
    expect(header()).toMatchObject({ kind: "connected", name: "2 of 2 reachable" });
    view.rerender(<GroupConnection group={active([me, alice({ state: "waiting", lastSeenAt: NOW - 30_000 }), bob()])} />);
    expect(header()).toMatchObject({ kind: "partial", name: "1 of 2 reachable" });
    expect(rows()[0]).toMatchObject({ key: ALICE, status: "Not reachable · last seen just now" });
    expect(edgeLabel(me)).toBe("You");
  });

  it("opens from the header and closes on Escape, handing focus back", async () => {
    const { user } = render(active([me, alice()]));
    const trigger = screen.getByTestId("group-connection-options");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("dialog", { name: "Group connection" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-connection-options")).toHaveFocus();
  });

  // At 375 px the popover is a fixed overlay over the messages: a Tab past its end went on to the controls under it.
  it("closes when Tab takes the focus out of it, leaving the focus where it went", async () => {
    const view = renderApp(<main tabIndex={-1}><GroupConnection group={active([me, alice(), bob({ state: "waiting" })])} /><button type="button">Next in the header</button></main>);
    act(() => view.engine.update({ groups: [active([me, alice(), bob({ state: "waiting" })])] }));
    await view.user.click(screen.getByTestId("group-connection-options"));
    // A press on the popover's text gives the focus to the page's <main tabIndex={-1}> (App.tsx): it stays open.
    await view.user.click(screen.getByTestId("group-connection-state"));
    expect(screen.getByRole("dialog", { name: "Group connection" })).toBeInTheDocument();
    // Tab goes round its own controls: Retry now is the last of them.
    screen.getByTestId("group-connection-options").focus();
    await view.user.tab();
    expect(screen.getByTestId("group-connection-reconnect")).toHaveFocus();
    expect(screen.getByRole("dialog", { name: "Group connection" })).toBeInTheDocument();
    // The focus going nowhere (a press on the page's plain text) is no Tab out of it either.
    act(() => screen.getByTestId("group-connection-reconnect").blur());
    expect(screen.getByRole("dialog", { name: "Group connection" })).toBeInTheDocument();
    screen.getByTestId("group-connection-reconnect").focus();
    await view.user.tab();
    expect(screen.getByRole("button", { name: "Next in the header" })).toHaveFocus();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-connection-options")).toHaveAttribute("aria-expanded", "false");
  });

  it("reconnects an edge that is down, and says so when that fails", async () => {
    const { user, engine } = await open(active([me, alice(), bob({ state: "waiting" })]));
    engine.on("connect", () => { throw new Error("You are offline. Go online before reconnecting."); });
    // Only the member who is down can be reconnected.
    expect(screen.getAllByTestId("group-connection-reconnect")).toHaveLength(1);
    // Thumb-sized on a phone; the desktop keeps its 32 px.
    expect(screen.getByTestId("group-connection-reconnect")).toHaveClass("min-h-8", "touch:min-h-11");
    await user.click(screen.getByTestId("group-connection-reconnect"));
    expect(engine.callsTo("connect")).toEqual([{ linkId: "edge-b" }]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Go online before reconnecting");
  });

  it("drops a failed Retry now's error once that member is back by themselves, and only then", async () => {
    const { user, engine, rerender } = await open(active([me, alice({ state: "waiting" }), bob({ state: "waiting" })]));
    engine.on("connect", () => { throw new Error("You are offline. Go online before reconnecting."); });
    await user.click(screen.getAllByTestId("group-connection-reconnect")[1]);
    expect(engine.callsTo("connect")).toEqual([{ linkId: "edge-b" }]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Go online before reconnecting");
    // Closed. Another member coming back says nothing of Bob's: his error stays, as he is still down.
    await user.keyboard("{Escape}");
    rerender(<GroupConnection group={active([me, alice(), bob({ state: "waiting" })])} />);
    await user.click(screen.getByTestId("group-connection-options"));
    expect(screen.getByRole("alert")).toHaveTextContent("Go online before reconnecting");
    // Bob back by himself, the popover closed: opened again, it says everyone is reachable and no alert.
    await user.keyboard("{Escape}");
    rerender(<GroupConnection group={active([me, alice(), bob()])} />);
    await user.click(screen.getByTestId("group-connection-options"));
    expect(header()).toMatchObject({ kind: "connected", popover: "2 of 2 reachable" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("group-connection-error")).not.toBeInTheDocument();
  });

  it.each([
    ["reached through a hub", () => [me, alice(), member({ key: BOB, nick: "Bob", online: true, viaHub: true, edge: edge({ linkId: "edge-b", state: "waiting", lastSeenAt: 0 }) })]],
    ["gone from the list", () => [me, alice()]],
  ])("drops a failed Retry now's error once that member is %s", async (_, members) => {
    const { user, engine, rerender } = await open(active([me, alice(), bob({ state: "waiting" })]));
    engine.on("connect", () => { throw new Error("You are offline. Go online before reconnecting."); });
    await user.click(screen.getByTestId("group-connection-reconnect"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Go online before reconnecting");
    await user.keyboard("{Escape}");
    rerender(<GroupConnection group={active(members())} />);
    await user.click(screen.getByTestId("group-connection-options"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("group-connection-error")).not.toBeInTheDocument();
  });

  it("keeps the keyboard in the panel while Retry now works, and on the member's row once they are back", async () => {
    const group = active([me, alice(), bob({ state: "waiting" })]);
    const { user, engine, rerender } = await open(group);
    let answer!: () => void;
    engine.on("connect", () => new Promise<void>(resolve => { answer = resolve; }));
    const retry = screen.getByTestId("group-connection-reconnect");
    retry.focus();
    await user.keyboard("{Enter}");
    expect(engine.callsTo("connect")).toEqual([{ linkId: "edge-b" }]);
    // Busy, not disabled: a disabled button drops the focus to the page, where Escape no longer closes the panel.
    expect(retry).toHaveTextContent("Trying…");
    expect(retry).toBeEnabled();
    expect(retry).toHaveAttribute("aria-busy", "true");
    expect(retry).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(engine.callsTo("connect")).toHaveLength(1);
    await act(async () => answer());
    // Bob is back: his Retry now goes, and his row has the focus, not the page.
    rerender(<GroupConnection group={active([me, alice(), bob()])} />);
    expect(screen.queryByTestId("group-connection-reconnect")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("group-connection-member")[1]).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("group-connection-options")).toHaveFocus();
  });

  it("says a dropped member is being reconnected by itself, with its attempt; the icon breathes, and the button only skips the wait", async () => {
    await open(active([me, alice(), bob({ state: "waiting", transport: undefined, reconnecting: true, attempt: 3, retryAt: NOW + 60_000 }),
      member({ key: CAROL, nick: "Carol", edge: edge({ linkId: "edge-c", state: "connecting", transport: undefined, reconnecting: true, attempt: 1 }) })]));
    expect(rows()).toEqual([
      { key: ALICE, state: "open", status: "Connected · WebRTC" },
      { key: BOB, state: "waiting", status: "Reconnecting… · attempt 3" },
      // A first attempt is no count worth saying.
      { key: CAROL, state: "connecting", status: "Reconnecting…" },
    ]);
    expect(header().name).toBe("1 of 3 reachable · Reconnecting to 2 members…");
    const trigger = screen.getByTestId("group-connection-options");
    expect(trigger).toHaveAttribute("data-reconnecting", "2");
    expect(within(trigger).getByTestId("group-connection-icon")).toHaveClass("motion-safe:animate-pulse");
    // "Retry now", secondary: not the accent of a main action.
    const retry = screen.getAllByTestId("group-connection-reconnect");
    expect(retry.map(b => b.textContent)).toEqual(["Retry now", "Retry now"]);
    expect(retry[0]).not.toHaveClass("text-accent");
  });

  it("a group at rest does not breathe", async () => {
    await open(active([me, alice(), bob({ state: "waiting", lastSeenAt: 0 })]));
    const trigger = screen.getByTestId("group-connection-options");
    expect(trigger).not.toHaveAttribute("data-reconnecting");
    expect(within(trigger).getByTestId("group-connection-icon")).not.toHaveClass("motion-safe:animate-pulse");
    expect(rows()[1].status).toBe("Not reachable · not seen yet");
  });

  it("offers no Reconnect for a member reached through a hub", async () => {
    await open(active([me, alice({ state: "waiting", lastSeenAt: 0 }), member({ key: BOB, nick: "Bob", online: true, viaHub: true, edge: edge({ linkId: "edge-b", state: "waiting", lastSeenAt: 0 }) })]));
    expect(rows()[1]).toMatchObject({ key: BOB, status: "Through a hub" });
    // Only Alice, who is really down, can be reconnected.
    expect(screen.getAllByTestId("group-connection-reconnect")).toHaveLength(1);
    expect(within(screen.getAllByTestId("group-connection-member")[0]).getByTestId("group-connection-reconnect")).toBeInTheDocument();
  });

  it("a private group on hubs says the app links to the admin and the hubs, never that each member is a direct link", async () => {
    await open({ ...active([me, alice(), bob(), member({ key: CAROL, nick: "Carol", online: true, viaHub: true })]), hubs: { hub: false } });
    const note = screen.getByTestId("group-connection-note");
    expect(note).toHaveTextContent("your app links to a few members only: the admin and the group's hubs");
    expect(note).toHaveTextContent("A hub sees who talks when, not what is said.");
    expect(note).not.toHaveTextContent("direct");
  });

  it("a member this device has no free native connection for says it waits for one", async () => {
    // Ghostly Desktop on Linux: its group links go over Iroh or HyperDHT, a few listeners shared with 1:1 chats.
    await open(active([me, alice({ transport: "iroh/1" }), bob({ state: "waiting", transport: undefined, noSlot: true })]), { transport: { protocol: "webrtc/1", relays: [], webrtc: false } });
    expect(rows()[1]).toMatchObject({ key: BOB, status: "Waiting for a free connection on this device" });
  });

  it("an app with no transport for group links says why no member is reachable, and offers no Reconnect that cannot help", async () => {
    await open(active([me, alice({ state: "connecting" }), bob({ state: "waiting" })]), { transport: { protocol: "webrtc/1", relays: [], webrtc: false, groupLinks: false } });
    expect(screen.getByTestId("group-connection-no-webrtc")).toHaveTextContent("Open the group in the web app or on another device.");
    expect(screen.queryByTestId("group-connection-reconnect")).not.toBeInTheDocument();
  });

  it("with Hide my IP on, says that is why, and where to change it, not to open the group elsewhere", async () => {
    // The Linux Desktop with no HyperDHT relay: its own Iroh and HyperDHT are left out for contacts, so no group link.
    await open(active([me, alice({ state: "connecting" }), bob({ state: "waiting" })]), { transport: { protocol: "webrtc/1", relays: [], webrtc: false, groupLinks: false }, settings: { relayOnly: true } });
    const hint = screen.getByTestId("group-connection-no-webrtc");
    expect(hint).toHaveTextContent("With Hide my IP on, HyperDHT needs a HyperDHT relay · Settings, Network");
    expect(hint).not.toHaveTextContent("web app");
  });

  it("offers no Reconnect while this device is offline", async () => {
    await open(active([me, alice({ state: "waiting" })]), { settings: { online: false } });
    expect(screen.queryByTestId("group-connection-reconnect")).not.toBeInTheDocument();
  });

  it("resets an open popover and a shared member's Retry now error when switching to another group", async () => {
    const first = groupView({ id: "group-1", status: "active", epoch: 1, members: [me, alice(), bob({ linkId: "edge-g1-b", state: "waiting" })] });
    const second = groupView({ id: "group-2", status: "active", epoch: 1, members: [me, alice(), bob({ linkId: "edge-g2-b", state: "waiting" })] });
    const { user, engine, rerender } = await open(first);
    engine.on("connect", () => { throw new Error("You are offline. Go online before reconnecting."); });
    await user.click(screen.getByTestId("group-connection-reconnect"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Go online before reconnecting");

    // Navigating to a second group closes the first group's open popover and clears the first group's Retry now error,
    // even when the same member (Bob) is also offline in the second group.
    rerender(<GroupConnection group={second} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("group-connection-options"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("group-connection-error")).not.toBeInTheDocument();
  });

  it("clears an in-flight Retry now from the previous group so the new group can retry and ignores the stale rejection", async () => {
    const first = groupView({ id: "group-1", status: "active", epoch: 1, members: [me, alice(), bob({ linkId: "edge-g1-b", state: "waiting" })] });
    const second = groupView({ id: "group-2", status: "active", epoch: 1, members: [me, bob(), member({ key: CAROL, nick: "Carol", edge: edge({ linkId: "edge-g2-c", state: "waiting", transport: undefined }) })] });
    const { user, engine, rerender } = await open(first);
    let rejectFirst!: (reason: Error) => void;
    let resolveSecond!: () => void;
    engine.on("connect", (params) => new Promise<void>((resolve, reject) => {
      if ((params as { linkId: string }).linkId === "edge-g1-b") rejectFirst = reject;
      else resolveSecond = resolve;
    }));

    await user.click(screen.getByTestId("group-connection-reconnect"));
    expect(engine.callsTo("connect")).toEqual([{ linkId: "edge-g1-b" }]);

    // Switch to group-2 while group-1's connect is still pending.
    rerender(<GroupConnection group={second} />);
    await user.click(screen.getByTestId("group-connection-options"));
    const retryCarol = screen.getByTestId("group-connection-reconnect");
    expect(retryCarol).toHaveTextContent("Retry now");
    expect(retryCarol).not.toHaveAttribute("aria-disabled");

    await user.click(retryCarol);
    expect(engine.callsTo("connect")).toEqual([{ linkId: "edge-g1-b" }, { linkId: "edge-g2-c" }]);
    expect(retryCarol).toHaveTextContent("Trying…");

    // Group-1's stale connect rejects: group-2 shows no error and keeps Carol's retry busy until Carol's own call settles.
    await act(async () => rejectFirst(new Error("You are offline. Go online before reconnecting.")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(retryCarol).toHaveTextContent("Trying…");

    await act(async () => resolveSecond());
    expect(retryCarol).toHaveTextContent("Retry now");
  });
});

describe("GroupConnection: a community is connected through its hubs", () => {
  const DAVE = "dave".padEnd(52, "y");
  // As the engine hands a community: an edge only for the hub my app is linked to; nothing says the others are online.
  const away = (key: string, nick: string) => member({ key, nick });
  const community = (members: GroupMemberView[], hub = false) => groupView({ status: "active", epoch: 3, profile: "community", members, community: { hub, hubs: 1, connected: members.filter(m => m.edge?.state === "open").length } });

  it.each<[string, GroupMemberView[], { kind: string; label: string; dot: string | null }]>([
    // Counted per member, twelve people on one hub read "1 of 11 reachable" with a warning dot while everything worked.
    ["an edge up to a hub: connected, whatever the number of members", [me, alice(), away(BOB, "Bob"), away(CAROL, "Carol"), away(DAVE, "Dave")], { kind: "connected", label: "Connected to the group", dot: "bg-accent" }],
    ["the hub's edge not up yet: connecting, not a failure", [me, alice({ state: "waiting", transport: undefined }), away(BOB, "Bob")], { kind: "waiting", label: "Connecting to the group…", dot: "bg-text-muted" }],
    ["the hub's edge failed", [me, alice({ state: "error", error: "ICE failed" }), away(BOB, "Bob")], { kind: "failure", label: "Nobody reachable", dot: "bg-danger" }],
    ["no edge at all (every other app is closed)", [me, away(ALICE, "Alice"), away(BOB, "Bob")], { kind: "waiting", label: "Nobody reachable", dot: "bg-text-muted" }],
  ])("%s", async (_, members, want) => {
    await open(community(members));
    expect(header()).toEqual({ kind: want.kind, name: want.label, popover: want.label, tooltip: want.label, dot: want.dot });
  });

  it("lists the edges my app holds, counts them alone, and says the rest go through the hubs", async () => {
    await open(community([me, alice(), away(BOB, "Bob"), away(CAROL, "Carol")]));
    expect(rows()).toEqual([{ key: ALICE, state: "open", status: "Connected · WebRTC" }]);
    expect(screen.getByTestId("group-connection-transports")).toHaveTextContent("1 of 1 live over WebRTC");
    expect(screen.getByTestId("group-connection-note")).toHaveTextContent("the hubs pass every message on to everyone");
    expect(screen.getByTestId("group-connection-note")).not.toHaveTextContent("direct");
  });

  it("the members panel does not call a member behind a hub not reachable", () => {
    const group = community([me, alice(), away(BOB, "Bob")]);
    const view = renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
    act(() => view.engine.update({ groups: [group] }));
    expect(screen.getAllByTestId("group-member-status").map(s => s.textContent)).toEqual(["Connected · WebRTC", "Through a hub"]);
    const dots = screen.getAllByTestId("group-member").map(row => within(row).getAllByRole("img")[0].getAttribute("aria-label"));
    expect(dots).toEqual(["reachable", "reachable", "Through a hub"]);
  });

  it("the members panel says a hub my edge to is not up is reached through the one that is", () => {
    // Two hubs: the edge to Alice is up, the one to Bob is not (it never opened, or it dropped). Bob's messages come through Alice.
    for (const state of ["waiting", "error", "connecting"] as const) {
      const group = community([me, alice(), bob({ state, transport: undefined, lastSeenAt: 0 })]);
      const view = renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
      act(() => view.engine.update({ groups: [group] }));
      expect(screen.getAllByTestId("group-member-status").map(s => s.textContent)).toEqual(["Connected · WebRTC", "Through a hub"]);
      view.unmount();
    }
  });

  it("the members panel keeps each edge's own state while no edge is up", () => {
    const group = community([me, alice({ state: "waiting", transport: undefined, lastSeenAt: 0 }), away(BOB, "Bob")]);
    const view = renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
    act(() => view.engine.update({ groups: [group] }));
    expect(screen.getAllByTestId("group-member-status").map(s => s.textContent)).toEqual(["Not reachable · not seen yet", "No connection yet"]);
  });

  it("the members panel says nobody is reached through a hub while my app reaches nobody", () => {
    // Offline, or every hub's app closed: no edge at all, so no hub carries anyone's messages to me.
    const group = community([me, away(ALICE, "Alice"), away(BOB, "Bob")]);
    const view = renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
    act(() => view.engine.update({ groups: [group] }));
    expect(screen.getAllByTestId("group-member-status").map(s => s.textContent)).toEqual(["No connection yet", "No connection yet"]);
    const dots = screen.getAllByTestId("group-member").map(row => within(row).getAllByRole("img")[0].getAttribute("aria-label"));
    expect(dots).toEqual(["reachable", "not reachable", "not reachable"]);
  });
});

describe("GroupMembersDialog: each member says how their edge is", () => {
  it("shows the edge's state under every other member's name", () => {
    const group = active([me, alice(), bob({ state: "waiting", lastSeenAt: 0 })]);
    const view = renderApp(<GroupMembersDialog group={group} onClose={() => {}} />);
    act(() => view.engine.update({ groups: [group] }));
    const statuses = screen.getAllByTestId("group-member-status").map(s => s.textContent);
    expect(statuses).toEqual(["Connected · WebRTC", "Not reachable · not seen yet"]);
  });
});
