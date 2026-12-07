import { act, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { LinkView } from "@ghostly/browser/shared/types";
import type { NostrContactView, NostrNoteView, NostrOwnView } from "@ghostly/browser/nostr/types";
import { ContactIdentitiesPanel } from "../../components/identities/ContactIdentitiesPanel";
import { NostrSection } from "../../components/nostr/NostrSection";
import { fakeEngine, linkView } from "../fakeEngine";
import { renderApp } from "../render";
import { identitiesView, now, receivedView } from "./views";

// covers: nostr.social.notes, nostr.social.follows

/**
 * Every engine state carries the chat's Nostr view and the person's own lists, and the extension's port sends each
 * state as JSON: they hold counts, and the card asks for the posts it shows (`nostrContactNotes`) while it is open.
 */
const npub = "npub1example";
const relays = ["wss://relay.test"];
// One load time for the file: a state built a second later carries the same posts, not posts loaded anew.
const fetchedAt = now() - 30;
const note = (id: string, content: string): NostrNoteView => ({ id, createdAt: fetchedAt - 30, content, reply: false });
const notesView = (patch: Partial<NonNullable<NostrContactView["notes"]>> = {}): NostrContactView => ({
  subject: npub, npub, notes: { fetchedAt, relays, count: 2, more: false, hidden: 0, authorMuted: false, ...patch },
});
const chat = (nostr: NostrContactView) => ({ links: [linkView({
  pairing: { status: "ready" } as LinkView["pairing"],
  identities: identitiesView({ received: [receivedView({ provider: "nostr", subject: npub, verified: { subject: npub, source: "Nostr signature" } })] }),
  nostr: [nostr],
})] });

async function openCard(nostr: NostrContactView) {
  const view = renderApp(<ContactIdentitiesPanel peerKey="peer" name="Alice" onClose={() => {}} />);
  document.documentElement.dataset.reduceMotion = "true";
  act(() => view.engine.update(chat(nostr)));
  await view.user.click(within(screen.getByTestId("chat-identities-received")).getAllByTestId("chat-identity-received")[0]);
  return view;
}

describe("a contact's Nostr posts", () => {
  it("are asked once when the card opens, kept through later states, and asked again when loaded anew", async () => {
    let answer!: (notes: NostrNoteView[]) => void;
    fakeEngine.on("nostrContactNotes", () => new Promise<NostrNoteView[]>(resolve => { answer = resolve; }));
    const { engine } = await openCard(notesView());
    expect(screen.getByTestId("nostr-notes-loading")).toHaveTextContent("Loading…");
    expect(engine.callsTo("nostrContactNotes")).toEqual([{ linkId: "link-1", subject: npub }]);
    await act(async () => answer([note("n1", "hello"), note("n2", "again")]));
    expect(screen.getAllByTestId("nostr-note").map(li => li.firstChild!.textContent)).toEqual(["hello", "again"]);

    // Another engine state, same posts: nothing asked (the ask goes out a microtask after the render, so it is waited).
    await act(async () => engine.update(chat(notesView())));
    expect(engine.callsTo("nostrContactNotes")).toHaveLength(1);

    // Loaded again (older ones added): asked again, the list shown meanwhile.
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again"), note("n3", "older")]);
    await act(async () => engine.update(chat(notesView({ count: 3, fetchedAt: fetchedAt + 30 }))));
    expect(engine.callsTo("nostrContactNotes")).toHaveLength(2);
    expect(screen.getAllByTestId("nostr-note")).toHaveLength(3);
  });

  // The last Older notes removes itself once the older notes are in: the focus fell to the page, the next Tab at its top.
  it("the last Older notes, pressed from the keyboard, hands the focus to the first note it brought in", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again"), note("n3", "older"), note("n4", "oldest")]);
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    expect(engine.callsTo("nostrLoadContact")).toEqual([{ linkId: "link-1", subject: npub, what: "notes", more: true }]);
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    await act(async () => engine.update(chat(notesView({ count: 4, more: false, fetchedAt: fetchedAt + 30 }))));
    expect(screen.queryByTestId("nostr-notes-more")).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")).toHaveLength(4));
    expect(screen.getAllByTestId("nostr-note")[2]).toHaveFocus();
  });

  // The relays had nothing older (the page before was a full one): the button went with no new note to take the focus.
  it("the last Older notes that brings none hands the focus to the last note", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    await act(async () => engine.update(chat(notesView({ more: false, fetchedAt: fetchedAt + 30 }))));
    expect(screen.queryByTestId("nostr-notes-more")).toBeNull();
    await waitFor(() => expect(engine.callsTo("nostrContactNotes")).toHaveLength(2));
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")[1]).toHaveFocus());
  });

  // The load time is in whole seconds: an Older notes that ends in the same second as the last load keeps the hand.
  it("an Older notes load in the same second still hands the focus to the first note it brought in", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again"), note("n3", "older"), note("n4", "oldest")]);
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    await act(async () => engine.update(chat(notesView({ count: 4, more: false }))));
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")).toHaveLength(4));
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")[2]).toHaveFocus());
  });

  it("an Older notes load in the same second that brings none hands the focus to the last note", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    await act(async () => engine.update(chat(notesView({ more: false }))));
    expect(screen.queryByTestId("nostr-notes-more")).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")[1]).toHaveFocus());
  });

  // Every note of the first page is muted: no note is shown, so the button beside it takes the focus.
  it("the last Older notes that brings none, with no note shown, hands the focus to Refresh notes", async () => {
    fakeEngine.on("nostrContactNotes", () => []);
    const { engine, user } = await openCard(notesView({ count: 0, hidden: 20, more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ count: 0, hidden: 20, more: true }), loading: "notes" })));
    await act(async () => engine.update(chat(notesView({ count: 0, hidden: 40, more: false, fetchedAt: fetchedAt + 30 }))));
    expect(screen.queryByTestId("nostr-notes-more")).toBeNull();
    await waitFor(() => expect(screen.getByTestId("nostr-load-notes")).toHaveFocus());
  });

  // The person's mute list refreshes while the older notes load: the shown list changes, but it is not the load's.
  it("a list change during the load leaves the focus for the first note the load brings in", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    await act(async () => engine.update(chat({ ...notesView({ more: true, hidden: 1 }), loading: "notes" })));
    await waitFor(() => expect(engine.callsTo("nostrContactNotes")).toHaveLength(2));
    await act(async () => {});
    expect(screen.getAllByTestId("nostr-note")[1]).not.toHaveFocus();
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again"), note("n3", "older")]);
    await act(async () => engine.update(chat(notesView({ count: 3, hidden: 1, more: false, fetchedAt: fetchedAt + 30 }))));
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")).toHaveLength(3));
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")[2]).toHaveFocus());
  });

  // Another state (the profile view changing) comes before the load is seen running: it is not the load's end.
  it("a state before the load is seen running keeps the hand", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ more: true }), profile: { fetchedAt, relays, stale: false, found: false } })));
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    await act(async () => engine.update(chat(notesView({ more: false, fetchedAt: fetchedAt + 30 }))));
    expect(screen.queryByTestId("nostr-notes-more")).toBeNull();
    await waitFor(() => expect(screen.getAllByTestId("nostr-note")[1]).toHaveFocus());
  });

  // The load failed (same load time, no new list), the focus having fallen to the page while the button was disabled:
  // neither the failure nor a later mute-list refresh moves it.
  it("a load that brings no new list moves no focus, then or at a later list change", async () => {
    fakeEngine.on("nostrContactNotes", () => [note("n1", "hello"), note("n2", "again")]);
    const { engine, user } = await openCard(notesView({ more: true }));
    const older = await screen.findByTestId("nostr-notes-more");
    fakeEngine.on("nostrLoadContact", () => undefined);
    older.focus();
    await user.keyboard("{Enter}");
    await act(async () => engine.update(chat({ ...notesView({ more: true }), loading: "notes" })));
    (document.activeElement as HTMLElement).blur();
    await act(async () => engine.update(chat({ ...notesView({ more: true }), error: "Relays did not answer" })));
    await act(async () => {});
    expect(document.body).toHaveFocus();
    await act(async () => engine.update(chat({ ...notesView({ more: true, hidden: 1 }), error: "Relays did not answer" })));
    await waitFor(() => expect(engine.callsTo("nostrContactNotes")).toHaveLength(2));
    await act(async () => {});
    expect(document.body).toHaveFocus();
  });

  it("asks nothing when none are shown, and says why the posts could not be read", async () => {
    fakeEngine.on("nostrContactNotes", () => { throw new Error("Peer is offline"); });
    const { engine } = await openCard(notesView({ count: 0 }));
    expect(screen.getByTestId("nostr-notes-none")).toBeInTheDocument();
    expect(engine.callsTo("nostrContactNotes")).toEqual([]);
    await act(async () => engine.update(chat(notesView())));
    expect(await screen.findByTestId("nostr-notes-error")).toHaveTextContent(/offline/i);
  });
});

it("Identities → Nostr counts the person's follow list from the state's count", () => {
  renderApp(<NostrSection />);
  const own: NostrOwnView = { subject: "a".repeat(64), npub: "npub1own", follows: { fetchedAt: now(), relays, stale: false, count: 2000, eventAt: 0 } };
  act(() => fakeEngine.update({ nostr: { own: [own], settings: { relays, autoLoadProfiles: false, publish: false } } }));
  expect(screen.getByTestId("nostr-own-follows")).toHaveTextContent(/You follow 2,?000 accounts\./);
});
