import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readStatusCard, statusCardText, type RoutineCard, type TaskCard } from "@ghostly/core";
import type { CardIndexRow, StoredMessage } from "@ghostly/browser/shared/types";
import { SidebarTasks } from "../../components/tasks/SidebarTasks";
import { isolate } from "../../lib/ownStatus";
import { saveSession } from "../../lib/storage";
import { Tasks } from "../../pages/Tasks";
import { fakeEngine, groupView, linkView } from "../fakeEngine";
import { renderApp } from "../render";

// covers: chat.tasks-board

/** The Tasks board (WISP 405 · Status Cards § The Tasks board): the page, a card, the phone's tabs, the keys. */

const NOW = Date.now();
const PEER = "peerkeycoordinator";
const task = (extra: Record<string, unknown> = {}) => readStatusCard({ kind: "task", id: "relay", title: "Fix relay rotation", status: "running", ...extra }) as TaskCard;
const routine = (extra: Record<string, unknown> = {}) => readStatusCard({ kind: "routine", id: "nightly", name: "Nightly bug hunt", schedule: "every day 01:00", state: "active", ...extra }) as RoutineCard;
let n = 0;
const row = (linkId: string, card: TaskCard | RoutineCard, patch: Partial<CardIndexRow> = {}): CardIndexRow => ({ linkId, id: `m${++n}`, card, sender: "peer", timestamp: NOW - 10 * 60_000 + n, ...patch });

const viewport = (width: number, height = 800) => (window as unknown as { happyDOM: { setViewport(v: { width: number; height: number }): void } }).happyDOM.setViewport({ width, height });
afterEach(() => viewport(1024, 768));

/** Where the app is, and what the navigation carried: a click on a card opens its chat on its message. */
function Where() {
  const location = useLocation();
  return <p data-testid="where" data-jump={String((location.state as { jumpTo?: string } | null)?.jumpTo ?? "")}>{location.pathname}</p>;
}

/** A profile with a 1:1 chat with a bot (Coordinator) and a group (Sala de Máquinas) where Hermes also posts. */
function profile(rows: CardIndexRow[], language?: "ar") {
  saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000, nick: "Coordinator" });
  const state = {
    links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, peerNick: "Coordinator" })],
    groups: [groupView({ id: "g1", name: "Sala de Máquinas", status: "active", members: [{ key: "me-key", me: true, nick: "Me" }, { key: "hermes-key", me: false, nick: "Hermes One" }] as never })],
  };
  let current = rows;
  const rendered = renderApp(<><Tasks /><Where /></>, { route: "/tasks", language });
  rendered.engine.on("statusCardIndex", () => current).setState(state);
  return { ...rendered, set: (next: CardIndexRow[]) => { current = next; } };
}

const column = (id: string) => screen.getByTestId("tasks-board").querySelector<HTMLElement>(`[data-column="${id}"]`)!;
const cardIds = (id: string) => within(column(id)).queryAllByTestId("board-card").map((c) => c.getAttribute("data-card-id"));
const loaded = () => waitFor(() => expect(screen.queryByTestId("tasks-board") ?? screen.queryByTestId("tasks-routines")).toBeInTheDocument());

const rowsOfThree = () => [
  row("link-1", task({ id: "relay", progress: 40, done: 2, total: 5, pr: { url: "https://github.com/o/r/pull/612", number: 612, additions: 123, deletions: 45 } })),
  row("group:g1", task({ id: "docs", title: "Write the WISP", status: "queued" }), { member: "hermes-key" }),
  row("group:g1", task({ id: "ci", title: "Fix the flaky spec", status: "done" }), { member: "hermes-key" }),
];

describe("the Tasks board", () => {
  it("gathers the tasks of every chat in columns by status, each with its count, and says how many are active", async () => {
    profile([...rowsOfThree(), row("link-1", task({ id: "old", status: "failed" })), row("link-1", task({ id: "gone", status: "cancelled" }))]);
    await loaded();
    expect(screen.getAllByTestId("board-column").map((c) => c.getAttribute("data-column"))).toEqual(["queued", "running", "blocked", "done", "closed"]);
    expect(screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent)).toEqual(["Queued1", "Running1", "Blocked0", "Done1", "Stopped2"]);
    expect(cardIds("queued")).toEqual(["docs"]);
    expect(cardIds("running")).toEqual(["relay"]);
    expect(cardIds("done")).toEqual(["ci"]);
    // Failed and cancelled share the last column.
    expect(cardIds("closed").sort()).toEqual(["gone", "old"]);
    expect(within(column("blocked")).getByTestId("board-column-empty")).toHaveTextContent("None");
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("2 active · 5 tasks");
  });

  it("a card is a button with its whole story as its name: title, status, progress, who and where, PR, age", async () => {
    profile(rowsOfThree());
    await loaded();
    const relay = within(column("running")).getByTestId("board-card");
    const open = within(relay).getByTestId("board-card-open");
    expect(open.tagName).toBe("BUTTON");
    expect(open).toHaveAccessibleName(new RegExp(`^Fix relay rotation, Running, 2 of 5, in ${isolate("Coordinator")}, PR #612, updated \\d+ min ago$`));
    // The whole title on hover; one line on the card.
    expect(open).toHaveAttribute("title", "Fix relay rotation");
    expect(within(relay).getByTestId("board-card-title")).toHaveTextContent("Fix relay rotation");
    expect(within(relay).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "40");
    expect(within(relay).getByTestId("board-card-age")).toHaveTextContent(/min ago/);
    // In a group, the card says which bot and which chat.
    const docs = within(column("queued")).getByTestId("board-card");
    expect(within(docs).getByTestId("board-card-open")).toHaveAccessibleName(new RegExp(`^Write the WISP, Queued, ${isolate("Hermes One")} in ${isolate("Sala de Máquinas")}, updated `));
    expect(within(docs).getByTestId("board-card-bot")).toHaveTextContent("Hermes One");
    expect(within(docs).getByTestId("board-card-chat")).toHaveTextContent("Sala de Máquinas");
  });

  it("shows at most three chips; the PR's opens outside the app; the rest is behind Details", async () => {
    const { user } = profile([row("group:g1", task({ id: "full", step: "Running the e2e", branch: "fix/relay", done: 2, total: 5,
      pr: { url: "https://github.com/o/r/pull/612", number: 612, additions: 123, deletions: 45, files: 7 } }), { member: "hermes-key" })]);
    await loaded();
    const card = screen.getByTestId("board-card");
    expect(within(card).getByTestId("board-card-chips").children).toHaveLength(3);
    const pr = within(card).getByTestId("board-card-pr");
    expect(pr).toHaveTextContent("PR #612github.com+123−45");
    expect(pr).toHaveAttribute("href", "https://github.com/o/r/pull/612");
    expect(pr).toHaveAttribute("target", "_blank");
    expect(pr).toHaveAttribute("rel", "noopener noreferrer");
    expect(pr).toHaveAttribute("title", "Open on github.com");

    expect(screen.queryByTestId("board-card-details")).not.toBeInTheDocument();
    const toggle = within(card).getByRole("button", { name: "Details" });
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    const details = within(card).getByTestId("board-card-details");
    expect(details).toHaveTextContent("Running · 2 of 5");
    expect(details).toHaveTextContent("Running the e2e");
    expect(details).toHaveTextContent("fix/relay");
    expect(details).toHaveTextContent("Files:7");
    // Details did not open the chat.
    expect(screen.getByTestId("where")).toHaveTextContent("/tasks");

    // Grouped by bot, the status takes the bot's place among the three.
    await user.click(screen.getByTestId("tasks-group-bot"));
    const chips = within(screen.getByTestId("board-card")).getByTestId("board-card-chips");
    expect(chips.children).toHaveLength(3);
    expect(within(chips).getByTestId("board-card-status")).toHaveTextContent("Running");
    expect(within(chips).queryByTestId("board-card-bot")).not.toBeInTheDocument();
  });

  it("a click, or Enter, opens the card's chat on its message", async () => {
    const rows = rowsOfThree();
    const { user } = profile(rows);
    await loaded();
    await user.click(within(column("queued")).getByTestId("board-card-open"));
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/group/g1"));
    expect(screen.getByTestId("where")).toHaveAttribute("data-jump", rows[1].id);
  });

  it("Enter on a 1:1 chat's card opens that chat on the card's message", async () => {
    const rows = rowsOfThree();
    const { user } = profile(rows);
    await loaded();
    within(column("running")).getByTestId("board-card-open").focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/chat/chat-1"));
    expect(screen.getByTestId("where")).toHaveAttribute("data-jump", rows[0].id);
  });

  it("the arrow keys move between cards and columns", async () => {
    const { user } = profile([
      row("link-1", task({ id: "q1", status: "queued" })), row("link-1", task({ id: "q2", status: "queued" })),
      row("link-1", task({ id: "r1" })),
      row("link-1", task({ id: "d1", status: "done" })), row("link-1", task({ id: "d2", status: "done" })),
    ]);
    await loaded();
    const focused = () => document.activeElement?.closest("[data-testid=board-card]")?.getAttribute("data-card-id");
    // The newest first: q2 above q1.
    within(column("queued")).getAllByTestId("board-card-open")[0].focus();
    expect(focused()).toBe("q2");
    await user.keyboard("{ArrowDown}");
    expect(focused()).toBe("q1");
    await user.keyboard("{ArrowDown}");
    expect(focused()).toBe("q1");
    // To the next column: its last card when it has fewer.
    await user.keyboard("{ArrowRight}");
    expect(focused()).toBe("r1");
    // Past the empty Blocked column, to Done.
    await user.keyboard("{ArrowRight}");
    expect(focused()).toBe("d2");
    await user.keyboard("{End}");
    expect(focused()).toBe("d1");
    await user.keyboard("{Home}");
    expect(focused()).toBe("d2");
    await user.keyboard("{ArrowLeft}{ArrowLeft}{ArrowUp}");
    expect(focused()).toBe("q2");
  });

  it("follows the cards as they are edited: an update moves a card to its column", async () => {
    const rows = rowsOfThree();
    const { engine, set } = profile(rows);
    await loaded();
    expect(cardIds("running")).toEqual(["relay"]);
    const done = task({ id: "relay", status: "done", progress: 100 });
    set([{ ...rows[0], card: done, editedAt: NOW }, rows[1], rows[2]]);
    // The chat's messages changed, as the engine tells every page: the card's message, edited.
    act(() => engine.messages("link-1", [{ linkId: "link-1", id: rows[0].id, text: statusCardText(done), sender: "peer", timestamp: rows[0].timestamp, via: "datalink", card: done, edit: { seq: 1, at: NOW, history: [] } } as StoredMessage]));
    await waitFor(() => expect(cardIds("done")).toEqual(["relay", "ci"]));
    expect(cardIds("running")).toEqual([]);
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("1 active · 3 tasks");
  });

  it("a deleted chat's cards leave the board", async () => {
    const rows = rowsOfThree();
    const { engine, set } = profile(rows);
    await loaded();
    expect(screen.getAllByTestId("board-card")).toHaveLength(3);
    // The group is forgotten: the engine drops its messages, and the state no longer lists it.
    set([rows[0]]);
    act(() => engine.update({ groups: [] }));
    await waitFor(() => expect(screen.getAllByTestId("board-card")).toHaveLength(1));
    expect(cardIds("running")).toEqual(["relay"]);
  });

  it("groups by bot or by chat instead, and filters by text", async () => {
    const { user } = profile(rowsOfThree());
    await loaded();
    await user.click(screen.getByTestId("tasks-group-bot"));
    expect(screen.getByTestId("tasks-group-bot")).toHaveAttribute("aria-checked", "true");
    expect(screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent)).toEqual(["Hermes One2", "Coordinator1"]);
    await user.click(screen.getByTestId("tasks-group-chat"));
    expect(screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent)).toEqual(["Sala de Máquinas2", "Coordinator1"]);
    await user.click(screen.getByTestId("tasks-group-status"));

    await user.type(screen.getByTestId("tasks-filter"), "wisp");
    expect(screen.getAllByTestId("board-card").map((c) => c.getAttribute("data-card-id"))).toEqual(["docs"]);
    await user.clear(screen.getByTestId("tasks-filter"));
    await user.type(screen.getByTestId("tasks-filter"), "nothing like it");
    expect(screen.queryAllByTestId("board-card")).toHaveLength(0);
    expect(screen.getByTestId("tasks-no-match")).toHaveTextContent("No task matches");
  });

  it("has Group by as one Tab stop, the chosen grouping, the arrows moving and choosing", async () => {
    const { user } = profile(rowsOfThree());
    await loaded();
    const group = screen.getByRole("radiogroup", { name: "Group by" });
    const radio = (g: string) => screen.getByTestId(`tasks-group-${g}`);
    const headings = () => screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent);
    expect(within(group).getAllByRole("radio").map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    radio("status").focus();
    await user.keyboard("{ArrowRight}");
    expect(radio("bot")).toHaveFocus();
    expect(radio("bot")).toHaveAttribute("aria-checked", "true");
    expect(headings()).toEqual(["Hermes One2", "Coordinator1"]);
    expect(within(group).getAllByRole("radio").map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    await user.keyboard("{End}");
    expect(radio("chat")).toHaveFocus();
    expect(radio("chat")).toHaveAttribute("aria-checked", "true");
    await user.keyboard("{ArrowDown}");
    expect(radio("status")).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(radio("chat")).toHaveFocus();
    await user.keyboard("{Home}");
    expect(radio("status")).toHaveAttribute("aria-checked", "true");
  });

  it("keeps finished tasks for a day, with older ones behind Show older", async () => {
    const { user } = profile([
      row("link-1", task({ id: "fresh", status: "done" })),
      row("link-1", task({ id: "stale", status: "done" }), { timestamp: NOW - 3 * 24 * 60 * 60_000 }),
      row("link-1", task({ id: "long", status: "running" }), { timestamp: NOW - 3 * 24 * 60 * 60_000 }),
    ]);
    await loaded();
    expect(cardIds("done")).toEqual(["fresh"]);
    expect(cardIds("running")).toEqual(["long"]);
    const older = within(column("done")).getByTestId("board-column-older");
    expect(older).toHaveTextContent("Show older (1)");
    await user.click(older);
    expect(cardIds("done")).toEqual(["fresh", "stale"]);
    expect(within(column("done")).getByTestId("board-column-older")).toHaveTextContent("Hide older");
  });

  it("Clear finished that takes the chosen tag's last task drops the tag, so the tasks still standing show", async () => {
    // The tag stayed chosen with its pill gone: "No tasks match", no cards, and nothing on screen to unpick it.
    const { user } = profile([
      row("link-1", task({ id: "relay", status: "running", tags: ["core"] })),
      row("link-1", task({ id: "done", status: "done", tags: ["old"] })),
    ]);
    await loaded();
    await user.click(within(screen.getByTestId("tasks-tags")).getByRole("button", { name: "old" }));
    expect(cardIds("done")).toEqual(["done"]);
    expect(cardIds("running")).toEqual([]);
    await user.click(screen.getByTestId("tasks-clear-finished"));
    expect(screen.queryByTestId("tasks-no-match")).not.toBeInTheDocument();
    expect(cardIds("running")).toEqual(["relay"]);
    expect(within(screen.getByTestId("tasks-tags")).getByRole("button", { name: "core" })).toHaveAttribute("aria-pressed", "false");
  });

  it("Clear finished hides the done, failed and cancelled tasks on this device, for good after a reload; a bot's update brings one back", async () => {
    const finished = () => [
      row("link-1", task({ id: "relay", status: "running" })),
      row("link-1", task({ id: "done", status: "done" })),
      row("group:g1", task({ id: "failed", title: "Fix the flaky spec", status: "failed" }), { member: "hermes-key" }),
    ];
    const first = profile(finished());
    await loaded();
    const clear = screen.getByTestId("tasks-clear-finished");
    expect(clear).toHaveTextContent("Clear finished");
    expect(clear).toHaveAttribute("title", expect.stringMatching(/on this device/));
    await first.user.click(clear);
    expect(cardIds("done")).toEqual([]);
    expect(cardIds("closed")).toEqual([]);
    expect(cardIds("running")).toEqual(["relay"]);
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("1 active · 1 task");
    // Nothing finished is left to clear.
    expect(screen.queryByTestId("tasks-clear-finished")).not.toBeInTheDocument();
    first.unmount();

    // The page again: still cleared. Then the bot runs the failed task again, and it is back in its new column.
    const again = profile(finished());
    await loaded();
    expect(cardIds("closed")).toEqual([]);
    const rerun = task({ id: "failed", title: "Fix the flaky spec", status: "running" }), at = Date.now() + 1_000;
    const back = row("group:g1", rerun, { member: "hermes-key", editedAt: at });
    again.set([...finished().slice(0, 2), back]);
    act(() => again.engine.messages("group:g1", [{ linkId: "group:g1", id: back.id, text: statusCardText(rerun), sender: "peer", timestamp: back.timestamp, via: "datalink", card: rerun, edit: { seq: 1, at, history: [] } } as StoredMessage]));
    await waitFor(() => expect(cardIds("running").sort()).toEqual(["failed", "relay"]));
  });

  it("Clear finished, gone under the keyboard, hands the focus to the next control in its row, not to the page", async () => {
    const { user } = profile([row("link-1", task({ id: "relay", status: "running" })), row("link-1", task({ id: "done", status: "done" }))]);
    await loaded();
    screen.getByTestId("tasks-clear-finished").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("tasks-clear-finished")).not.toBeInTheDocument();
    expect(screen.getByTestId("tasks-group-status")).toHaveFocus();
  });

  it("with Group by on Bot, Clear finished hands the focus to the chosen option, not the first one", async () => {
    const { user } = profile([row("link-1", task({ id: "relay", status: "running" })), row("link-1", task({ id: "done", status: "done" }))]);
    await loaded();
    await user.click(screen.getByTestId("tasks-group-bot"));
    screen.getByTestId("tasks-clear-finished").focus();
    await user.keyboard("{Enter}");
    expect(screen.getByTestId("tasks-group-bot")).toHaveFocus();
  });

  it("Clear finished leaves the focus where it is when it was not lost (a click from the filter)", async () => {
    const { user } = profile([row("link-1", task({ id: "relay", status: "running" })), row("link-1", task({ id: "done", status: "done" }))]);
    await loaded();
    await user.click(screen.getByTestId("tasks-filter"));
    fireEvent.click(screen.getByTestId("tasks-clear-finished"));
    expect(screen.queryByTestId("tasks-clear-finished")).not.toBeInTheDocument();
    expect(screen.getByTestId("tasks-filter")).toHaveFocus();
  });

  it("with routines too, Clear finished hands the focus to the Tasks/Routines switch after it", async () => {
    const { user } = profile([row("link-1", task({ id: "done", status: "done" })), row("link-1", routine())]);
    await loaded();
    screen.getByTestId("tasks-clear-finished").focus();
    await user.keyboard("{Enter}");
    expect(screen.queryByTestId("tasks-clear-finished")).not.toBeInTheDocument();
    expect(screen.getByTestId("tasks-view-tasks")).toHaveFocus();
  });

  it("with hundreds of cards, draws fifty a column and more on Show more", async () => {
    const many = Array.from({ length: 500 }, (_, i) => row("link-1", task({ id: `t${i}`, title: `Task ${i}`, status: i % 5 === 0 ? "queued" : "running" })));
    const { user } = profile(many);
    await loaded();
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("500 active · 500 tasks");
    expect(within(column("running")).getByTestId("board-column-count")).toHaveTextContent("400");
    expect(cardIds("running")).toHaveLength(50);
    expect(cardIds("queued")).toHaveLength(50);
    expect(screen.getAllByTestId("board-card")).toHaveLength(100);
    const more = within(column("running")).getByTestId("board-column-more");
    expect(more).toHaveTextContent("Show more (350)");
    await user.click(more);
    expect(cardIds("running")).toHaveLength(100);
  });

  it("the last Show more, pressed from the keyboard, hands the focus to the first card it showed", async () => {
    const many = Array.from({ length: 70 }, (_, i) => row("link-1", task({ id: `t${i}`, title: `Task ${i}`, status: "running" })));
    const { user } = profile(many);
    await loaded();
    const more = within(column("running")).getByTestId("board-column-more");
    expect(more).toHaveTextContent("Show more (20)");
    more.focus();
    await user.keyboard("{Enter}");
    expect(within(column("running")).queryByTestId("board-column-more")).not.toBeInTheDocument();
    const opens = within(column("running")).getAllByTestId("board-card-open");
    expect(opens).toHaveLength(70);
    expect(opens[50]).toHaveFocus();
  });

  it("keeps the chosen view, grouping and tag filled in forced colors, where the accent's background is gone", async () => {
    const { user } = profile([...rowsOfThree(), row("link-1", task({ id: "t", tags: ["core"] })), row("group:g1", routine(), { member: "hermes-key" })]);
    await loaded();
    await user.click(screen.getByTestId("tasks-group-bot"));
    await user.click(screen.getAllByTestId("tasks-tag")[0]);
    const pills = [screen.getByTestId("tasks-view-tasks"), screen.getByTestId("tasks-view-routines"), ...screen.getAllByRole("radio"), ...screen.getAllByTestId("tasks-tag")];
    const chosen = (el: HTMLElement) => el.getAttribute("aria-pressed") === "true" || el.getAttribute("aria-checked") === "true";
    expect(pills.filter(chosen).map((el) => el.dataset.testid)).toEqual(["tasks-view-tasks", "tasks-group-bot", "tasks-tag"]);
    for (const pill of pills) expect(pill.classList.contains("forced-colors:bg-[color:Highlight]"), pill.dataset.testid).toBe(chosen(pill));
  });

  it("lists routines on their own tab, a line each, never in the columns", async () => {
    const rows = [...rowsOfThree(), row("group:g1", routine({ lastRun: { at: NOW - 3_600_000, result: "ok" } }), { member: "hermes-key" })];
    const { user } = profile(rows);
    await loaded();
    expect(screen.getAllByTestId("board-card")).toHaveLength(3);
    expect(screen.getByTestId("tasks-view-routines")).toHaveTextContent("Routines 1");
    await user.click(screen.getByTestId("tasks-view-routines"));
    expect(screen.queryByTestId("tasks-board")).not.toBeInTheDocument();
    const line = screen.getByTestId("board-routine");
    expect(line).toHaveTextContent("Nightly bug hunt");
    expect(line).toHaveTextContent(`${isolate("Hermes One")} in ${isolate("Sala de Máquinas")}`);
    expect(line).toHaveTextContent("Last run: OK");
    await user.click(line);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/group/g1"));
    expect(screen.getByTestId("where")).toHaveAttribute("data-jump", rows[3].id);
  });

  it("in Arabic, isolates a Latin bot's and chat's names in a routine's line and a card's name, so the sentence keeps its order", async () => {
    const { user } = profile([...rowsOfThree(), row("group:g1", routine(), { member: "hermes-key" })], "ar");
    await loaded();
    const from = `${isolate("Hermes One")} في ${isolate("Sala de Máquinas")}`;
    const docs = screen.getByTestId("tasks-board").querySelector<HTMLElement>('[data-card-id="docs"]')!;
    expect(within(docs).getByTestId("board-card-open").getAttribute("aria-label")).toContain(from);
    await user.click(screen.getByTestId("tasks-view-routines"));
    // Not a <bdi>: it took its direction from "Hermes", left to right, and the line read "Sala de Máquinas في Hermes One".
    const where = screen.getByTestId("board-routine-where");
    expect(where.textContent).toBe(from);
    expect(where.tagName).toBe("SPAN");
    expect(where.closest("bdi")).toBeNull();
  });

  it("with no card at all, says what tasks are in a line, with the details behind the info button", async () => {
    const { user, engine } = profile([]);
    await waitFor(() => expect(engine.callsTo("statusCardIndex").length).toBeGreaterThan(0));
    expect(screen.getByTestId("tasks-empty")).toHaveTextContent("No tasks yet");
    expect(screen.getByTestId("tasks-empty")).toHaveTextContent("Task cards from bots in your chats show up here.");
    expect(screen.queryByTestId("tasks-board")).not.toBeInTheDocument();
    expect(screen.queryByTestId("tasks-info-text")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("tasks-info"));
    expect(screen.getByTestId("tasks-info-text")).toHaveTextContent(/its bot changes the status/);
  });

  it("has nothing that moves a card: no drag, no status control", async () => {
    profile(rowsOfThree());
    await loaded();
    expect(document.querySelector("[draggable=true]")).toBeNull();
    expect(screen.getByTestId("tasks-board").querySelector("select, input, [role=combobox]")).toBeNull();
  });

  it.each([["en", "You", "“You”"], ["pt", "Você", "“Você”"]] as const)("in %s, a contact named the app's word for me is quoted on their cards, mine say it plainly", async (language, word, quoted) => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000, nick: word });
    const { engine } = renderApp(<Tasks />, { route: "/tasks", language });
    engine.on("statusCardIndex", () => [
      row("link-1", task({ id: "theirs", title: "Their own task" })),
      row("group:g1", task({ id: "in-group", title: "Their group task", status: "queued" }), { member: "them-in-g1" }),
      row("group:g1", task({ id: "mine", title: "My own task", status: "blocked" }), { sender: "me" }),
    ]).setState({
      links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, peerNick: word })],
      groups: [groupView({ id: "g1", name: "G", status: "active", memberLinks: { "link-1": "them-in-g1" }, members: [{ key: "me-key", me: true, nick: "Me" }, { key: "them-in-g1", me: false, nick: word }] as never })],
    });
    await loaded();
    const card = (id: string) => screen.getByTestId("tasks-board").querySelector<HTMLElement>(`[data-card-id="${id}"]`)!;
    expect(within(card("theirs")).getByTestId("board-card-bot")).toHaveTextContent(quoted);
    // Their face's initial is their name's first letter, not the quote mark.
    expect(within(card("theirs")).getByTestId("member-face")).toHaveTextContent(new RegExp(`^${word[0]}$`));
    expect(within(card("in-group")).getByTestId("board-card-bot")).toHaveTextContent(quoted);
    expect(within(card("in-group")).getByTestId("board-card-chat")).toHaveTextContent("G");
    expect(within(card("mine")).getByTestId("board-card-bot")).toHaveTextContent(word);
    expect(within(card("mine")).getByTestId("board-card-bot")).not.toHaveTextContent("“");
  });
});

describe("richer task cards on the board", () => {
  const pr = (extra: Record<string, unknown> = {}) => ({ url: "https://github.com/o/r/pull/612", number: 612, ...extra });

  it("a task whose pull request is open sits in Review, between Blocked and Done, still running", async () => {
    profile([
      row("link-1", task({ id: "reviewing", pr: pr({ state: "open", checks: "passing" }) })),
      row("link-1", task({ id: "drafting", pr: pr({ state: "draft" }) })),
      row("link-1", task({ id: "merged", status: "done", pr: pr({ state: "merged" }) })),
    ]);
    await loaded();
    expect(screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent)).toEqual(["Queued0", "Running1", "Blocked0", "Review1", "Done1", "Stopped0"]);
    expect(cardIds("review")).toEqual(["reviewing"]);
    expect(cardIds("running")).toEqual(["drafting"]);
    expect(cardIds("done")).toEqual(["merged"]);
    expect(within(column("review")).getByTestId("board-card")).toHaveAttribute("data-status", "running");
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("2 active · 3 tasks");
  });

  it("without a pull request state on any card, the board has no Review column", async () => {
    profile(rowsOfThree());
    await loaded();
    expect(screen.getByTestId("tasks-board").querySelector('[data-column="review"]')).toBeNull();
  });

  it("the pull request's chip carries its checks as a mark with words, and its state in its name and Details", async () => {
    const { user } = profile([
      row("link-1", task({ id: "pass", pr: pr({ state: "open", checks: "passing" }) })),
      row("link-1", task({ id: "fail", status: "blocked", pr: pr({ state: "open", checks: "failing" }) })),
      row("link-1", task({ id: "wait", status: "queued", pr: pr({ state: "draft", checks: "pending" }) })),
    ]);
    await loaded();
    const card = (id: string) => screen.getByTestId("tasks-board").querySelector<HTMLElement>(`[data-testid="board-card"][data-card-id="${id}"]`)!;
    expect(within(card("pass")).getByTestId("board-card-checks")).toHaveAttribute("data-checks", "passing");
    expect(within(card("pass")).getByTestId("board-card-checks")).toHaveTextContent("✓Checks passing");
    expect(within(card("fail")).getByTestId("board-card-checks")).toHaveTextContent("✕Checks failing");
    expect(within(card("wait")).getByTestId("board-card-checks")).toHaveTextContent("●Checks pending");
    expect(within(card("wait")).getByTestId("board-card-checks").className).toContain("text-warn-ink");
    expect(within(card("pass")).getByTestId("board-card-pr")).toHaveAttribute("title", "Open on github.com · Open · Checks passing");
    expect(within(card("pass")).getByTestId("board-card-open")).toHaveAccessibleName(/PR #612, Open, Checks passing, updated /);
    await user.click(within(card("wait")).getByRole("button", { name: "Details" }));
    expect(within(card("wait")).getByTestId("board-card-pr-standing")).toHaveTextContent("Draft · Checks pending");
  });

  it("the pull request's chip shows where it goes on the card, in its name and in Details, not only on hover", async () => {
    const { user } = profile([row("link-1", task({ pr: { url: "https://evil.example/github.com/o/r/pull/612", number: 612, additions: 3, deletions: 1 } }))]);
    await loaded();
    const card = screen.getByTestId("board-card");
    const chip = within(card).getByTestId("board-card-pr");
    expect(chip).toHaveAttribute("href", "https://evil.example/github.com/o/r/pull/612");
    expect(within(chip).getByTestId("board-card-pr-host")).toHaveTextContent(/^evil\.example$/);
    expect(chip).toHaveAccessibleName("PR #612 · Open on evil.example");
    await user.click(within(card).getByRole("button", { name: "Details" }));
    expect(within(card).getByTestId("board-card-pr-standing")).toHaveTextContent(/^evil\.example$/);
  });

  it("shows tags as chips (three chips at most, all of them in Details) and filters by one", async () => {
    const { user } = profile([
      row("link-1", task({ id: "a", tags: ["core", "web"] })),
      row("link-1", task({ id: "b", tags: ["core"], pr: pr() })),
      row("group:g1", task({ id: "c", tags: ["cli", "docs", "web"], pr: pr() }), { member: "hermes-key" }),
    ]);
    await loaded();
    const card = (id: string) => screen.getByTestId("tasks-board").querySelector<HTMLElement>(`[data-testid="board-card"][data-card-id="${id}"]`)!;
    // A 1:1 chat's card: its bot, then its tags.
    expect(within(card("a")).getAllByTestId("board-card-tag").map((el) => el.textContent)).toEqual(["core", "web"]);
    // Bot, chat and pull request take the three places: the tags are in Details.
    expect(within(card("c")).getByTestId("board-card-chips").children).toHaveLength(3);
    expect(within(card("c")).queryByTestId("board-card-tag")).not.toBeInTheDocument();
    await user.click(within(card("c")).getByRole("button", { name: "Details" }));
    expect(within(card("c")).getByTestId("board-card-tags")).toHaveTextContent("cli, docs, web");

    // The tags to filter by, the most used first; a card's tag chip filters too.
    expect(within(screen.getByTestId("tasks-tags")).getAllByTestId("tasks-tag").map((el) => el.textContent)).toEqual(["core", "web", "cli", "docs"]);
    await user.click(within(screen.getByTestId("tasks-tags")).getByRole("button", { name: "web" }));
    expect(screen.getAllByTestId("board-card").map((c) => c.getAttribute("data-card-id")).sort()).toEqual(["a", "c"]);
    expect(within(screen.getByTestId("tasks-tags")).getByRole("button", { name: "web" })).toHaveAttribute("aria-pressed", "true");
    await user.click(within(screen.getByTestId("tasks-tags")).getByRole("button", { name: "web" }));
    expect(screen.getAllByTestId("board-card")).toHaveLength(3);
    await user.click(within(card("a")).getAllByTestId("board-card-tag")[0]);
    expect(screen.getAllByTestId("board-card").map((c) => c.getAttribute("data-card-id")).sort()).toEqual(["a", "b"]);
    expect(screen.getByTestId("where")).toHaveTextContent("/tasks");
  });

  it("in Arabic, cuts a long Latin tag to filter by in the tag's own direction, so it keeps its start", async () => {
    // The pill cut the tag in the page's direction with the tag in a <bdi> inside it: in Arabic a Latin tag longer than
    // the pill's 160 px lost its start. The <bdi> (dir=auto) is the box that cuts, as a card's own tag chip is.
    const long = "infrastructure-releasing";
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000, nick: "Coordinator" });
    const rendered = renderApp(<Tasks />, { route: "/tasks", language: "ar" });
    rendered.engine.on("statusCardIndex", () => [row("link-1", task({ id: "a", tags: [long] }))]).setState({ links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, peerNick: "Coordinator" })], groups: [] });
    await loaded();
    const pill = within(screen.getByTestId("tasks-tags")).getByTestId("tasks-tag");
    const name = pill.querySelector("bdi")!;
    expect(name).toHaveTextContent(long);
    expect(name).toHaveClass("min-w-0", "truncate");
    // The pill lays the tag out at 160 px at most and does not cut it in the page's direction itself.
    expect(pill).toHaveClass("max-w-40");
    expect(pill).not.toHaveClass("truncate");
  });

  it("gives a card's tag and pull request chips a 24 px tall box on a phone, keeping the pill's look, and its parts toggle 24 px", async () => {
    profile([
      row("link-1", task({ id: "b", tags: ["core"], pr: pr() })),
      row("link-1", task({ id: "part", title: "Part", parent: "b" })),
    ]);
    await loaded();
    const card = screen.getByTestId("tasks-board").querySelector<HTMLElement>('[data-testid="board-card"][data-card-id="b"]')!;
    // An 18 px pill in a transparent 3 px border on each side: the box is 24 px, the colour stays on the pill.
    for (const target of [within(card).getByTestId("board-card-tag"), within(card).getByTestId("board-card-pr")]) {
      expect(target).toHaveClass("max-md:border-y-[3px]", "border-transparent", "bg-clip-padding");
      expect(target).not.toHaveClass("border-none");
    }
    expect(within(card).getByTestId("board-card-stack-toggle")).toHaveClass("min-h-6", "max-md:min-h-8");
  });

  it("stacks a task's parts under it with how many are done; a part opens its own message", async () => {
    const rows = [
      row("group:g1", task({ id: "epic", title: "Relay rework" }), { member: "hermes-key" }),
      row("group:g1", task({ id: "codec", title: "Codec", parent: "epic", status: "done" }), { member: "hermes-key" }),
      row("group:g1", task({ id: "engine", title: "Engine", parent: "epic" }), { member: "hermes-key" }),
      row("group:g1", task({ id: "orphan", title: "Orphan", parent: "never-sent", status: "queued" }), { member: "hermes-key" }),
    ];
    const { user } = profile(rows);
    await loaded();
    // The parts are in no column of their own; a part whose parent is missing stands alone.
    expect(cardIds("running")).toEqual(["epic"]);
    expect(cardIds("done")).toEqual([]);
    expect(cardIds("queued")).toEqual(["orphan"]);
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("3 active · 4 tasks");
    const epic = within(column("running")).getByTestId("board-card");
    expect(within(epic).getByTestId("board-card-parts")).toHaveTextContent("1 of 2 done");
    expect(within(epic).getByTestId("board-card-open")).toHaveAccessibleName(/^Relay rework, Running, 1 of 2 done, /);
    expect(within(epic).queryByTestId("board-card-part")).not.toBeInTheDocument();
    const toggle = within(epic).getByTestId("board-card-stack-toggle");
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(within(epic).getAllByTestId("board-card-part").map((p) => p.textContent)).toEqual(["EngineRunning", "CodecDone"]);
    await user.click(within(epic).getAllByTestId("board-card-part")[1]);
    await waitFor(() => expect(screen.getByTestId("where")).toHaveTextContent("/group/g1"));
    expect(screen.getByTestId("where")).toHaveAttribute("data-jump", rows[1].id);
  });
});

describe("a card a bot sent to several chats", () => {
  /** The Coordinator is a contact and a member of two groups, under a key of its own in each; each group knows its chat. */
  function everywhere() {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000, nick: "Coordinator" });
    const members = (key: string) => [{ key: "me-key", me: true, nick: "Me" }, { key, me: false, nick: "Coordinator" }] as never;
    const state = {
      links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, peerNick: "Coordinator" })],
      groups: [
        groupView({ id: "g1", name: "Sala de Máquinas", status: "active", memberLinks: { "link-1": "coord-in-g1" }, members: members("coord-in-g1") }),
        groupView({ id: "g2", name: "Phone", status: "active", memberLinks: { "link-1": "coord-in-g2" }, members: members("coord-in-g2") }),
      ],
    };
    return state;
  }
  const blocked = task({ status: "blocked", title: "Wait for the relay" });
  const copies = () => [
    row("link-1", blocked, { id: "in-chat", editedAt: NOW - 3 * 60_000 }),
    row("group:g1", blocked, { id: "in-g1", member: "coord-in-g1", editedAt: NOW - 2 * 60_000 }),
    row("group:g2", blocked, { id: "in-g2", member: "coord-in-g2", editedAt: NOW - 60_000 }),
    row("link-1", task({ id: "alone", status: "blocked" })),
  ];

  it("is one card and counts once in its column and in the header, with the chats it lives in", async () => {
    const state = everywhere();
    const { user, engine } = renderApp(<><Tasks /><Where /></>, { route: "/tasks" });
    engine.on("statusCardIndex", copies).setState(state);
    await loaded();
    expect(within(column("blocked")).getByRole("heading")).toHaveTextContent("Blocked2");
    expect(cardIds("blocked").sort()).toEqual(["alone", "relay"]);
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("2 active · 2 tasks");

    const card = column("blocked").querySelector<HTMLElement>('[data-card-id="relay"]')!;
    expect(within(card).getByTestId("board-card-bot")).toHaveTextContent("Coordinator");
    // The chat it changed last in, and one more: the bot's own chat is the bot's chip.
    const chats = within(card).getByTestId("board-card-chat");
    expect(chats).toHaveTextContent("Phone+1");
    expect(chats).toHaveAttribute("title", "Phone, Sala de Máquinas");
    expect(within(card).getByTestId("board-card-open")).toHaveAccessibleName(expect.stringContaining(`Blocked, ${isolate("Coordinator")} in ${isolate("Phone")}, ${isolate("Sala de Máquinas")}, updated`));
    await user.click(within(card).getByTestId("board-card-details-toggle"));
    expect(within(card).getByTestId("board-card-chats")).toHaveTextContent("Phone, Sala de Máquinas, Coordinator");

    // It opens where it changed last.
    await user.click(within(card).getByTestId("board-card-open"));
    expect(screen.getByTestId("where")).toHaveTextContent("/group/g2");
    expect(screen.getByTestId("where")).toHaveAttribute("data-jump", "in-g2");
  });

  it("in Arabic, lists its chats and tags the way Arabic lists them, not with an English comma", async () => {
    const state = everywhere();
    const tagged = { ...blocked, tags: ["core", "web"] };
    const { user, engine } = renderApp(<Tasks />, { route: "/tasks", language: "ar" });
    engine.on("statusCardIndex", () => [
      row("link-1", tagged, { id: "in-chat", editedAt: NOW - 3 * 60_000 }),
      row("group:g1", tagged, { id: "in-g1", member: "coord-in-g1", editedAt: NOW - 2 * 60_000 }),
      row("group:g2", tagged, { id: "in-g2", member: "coord-in-g2", editedAt: NOW - 60_000 }),
    ]).setState(state);
    await loaded();
    const card = screen.getByTestId("tasks-board").querySelector<HTMLElement>('[data-card-id="relay"]')!;
    expect(within(card).getByTestId("board-card-chat")).toHaveAttribute("title", "Phone وSala de Máquinas");
    const label = within(card).getByTestId("board-card-open").getAttribute("aria-label")!;
    expect(label).toContain(`${isolate("Phone")} و${isolate("Sala de Máquinas")}`);
    expect(label).not.toContain(", ");
    await user.click(within(card).getByTestId("board-card-details-toggle"));
    // Each chat and tag in its own direction, the list's words between them in the page's.
    const chats = within(card).getByTestId("board-card-chats");
    expect(chats).toHaveTextContent("Phone وSala de Máquinas وCoordinator");
    expect([...chats.querySelectorAll("bdi")].map((name) => name.textContent)).toEqual(["Phone", "Sala de Máquinas", "Coordinator"]);
    const tags = within(card).getByTestId("board-card-tags");
    expect(tags).toHaveTextContent("core وweb");
    expect([...tags.querySelectorAll("bdi")].map((tag) => tag.textContent)).toEqual(["core", "web"]);
  });

  it("is one bot's: a column for the bot, and a column for each chat it is in", async () => {
    const state = everywhere();
    const { user, engine } = renderApp(<Tasks />, { route: "/tasks" });
    engine.on("statusCardIndex", copies).setState(state);
    await loaded();
    await user.click(screen.getByTestId("tasks-group-bot"));
    expect(screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent)).toEqual(["Coordinator2"]);
    await user.click(screen.getByTestId("tasks-group-chat"));
    expect(screen.getAllByTestId("board-column").map((c) => within(c).getByRole("heading").textContent).sort()).toEqual(["Coordinator2", "Phone1", "Sala de Máquinas1"]);
  });

  it("a member of another group who takes the bot's name and card id has a card of their own, under that group", async () => {
    saveSession({ id: "chat-1", profile: "paired-chat/1", mySeedB64: "c2VlZA", peerPubKeyB64: PEER, encKeyB64: "a2V5", messages: [], createdAt: 1_700_000_000_000, nick: "Coordinator" });
    const state = {
      links: [linkView({ id: "link-1", peerPubKeyZ32: PEER, peerNick: "Coordinator" })],
      groups: [groupView({ id: "town", name: "Town square", status: "active", members: [{ key: "me-key", me: true, nick: "Me" }, { key: "namesake", me: false, nick: "Coordinator" }] as never })],
    };
    const rows = [
      row("link-1", task({ id: "deploy", title: "Deploy to prod" }), { id: "in-chat", timestamp: NOW - 60_000 }),
      row("group:town", task({ id: "deploy", title: "Approve the deploy at the link", status: "blocked" }), { id: "in-town", member: "namesake", timestamp: NOW - 50_000 }),
    ];
    const { engine } = renderApp(<Tasks />, { route: "/tasks" });
    engine.on("statusCardIndex", () => rows).setState(state);
    await loaded();
    expect(cardIds("running")).toEqual(["deploy"]);
    expect(cardIds("blocked")).toEqual(["deploy"]);
    const real = column("running").querySelector<HTMLElement>('[data-card-id="deploy"]')!;
    expect(real).toHaveTextContent("Deploy to prod");
    expect(real).not.toHaveTextContent("Town square");
    expect(within(column("blocked")).getByTestId("board-card-chat")).toHaveTextContent("Town square");
    expect(screen.getByTestId("tasks-summary")).toHaveTextContent("2 active · 2 tasks");
  });

  it("counts once on the way to the board", async () => {
    const state = everywhere();
    const { engine } = renderApp(<SidebarTasks active={false} onOpen={() => {}} />);
    engine.on("statusCardIndex", copies).setState(state);
    act(() => engine.messages("link-1", [{ linkId: "link-1", id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", card: blocked } as StoredMessage]));
    const entry = await screen.findByTestId("sidebar-tasks");
    await waitFor(() => expect(within(entry).getByTestId("sidebar-tasks-summary")).toHaveTextContent("2 active"));
    expect(entry).toHaveAccessibleName("Tasks, 2 active");
  });
});

describe("the Tasks board on a phone", () => {
  it("shows the columns as tabs with their counts, one column for each", async () => {
    viewport(375, 740);
    const { user } = profile(rowsOfThree());
    await loaded();
    expect(screen.getByTestId("tasks-board")).toHaveAttribute("data-layout", "tabs");
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["Queued1", "Running1", "Blocked0", "Done1", "Stopped0"]);
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["true", "false", "false", "false", "false"]);
    // Each tab names its panel, and each panel its tab.
    const panels = screen.getAllByRole("tabpanel");
    expect(panels).toHaveLength(5);
    expect(panels[1]).toHaveAttribute("aria-labelledby", tabs[1].id);
    expect(tabs[1]).toHaveAttribute("aria-controls", panels[1].id);
    await user.click(tabs[3]);
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual(["false", "false", "false", "true", "false"]);
    // The arrow keys move between the tabs.
    await user.keyboard("{ArrowLeft}");
    expect(tabs[2]).toHaveAttribute("aria-selected", "true");
    expect(tabs[2]).toHaveFocus();
    await user.keyboard("{Home}");
    expect(tabs[0]).toHaveAttribute("aria-selected", "true");
  });

  it("gives Group by, the tag filters, Clear finished and the column tabs 44 px targets, as the app's other phone controls", async () => {
    viewport(375, 740);
    profile([...rowsOfThree(), row("link-1", task({ id: "tagged", tags: ["web"] }))]);
    await loaded();
    const targets = [
      ...["status", "bot", "chat"].map((g) => screen.getByTestId(`tasks-group-${g}`)),
      ...screen.getAllByTestId("tasks-tag"),
      screen.getByTestId("tasks-clear-finished"),
    ];
    // At least 44 × 44 where a tap lands, a short word ("Bot", "web") included; in px, as phoneTargetsPx pins (#8056).
    for (const target of targets) {
      expect(target, target.textContent!).toHaveClass("touch:min-h-[44px]", "touch:min-w-[44px]");
      expect(target.className, target.textContent!).not.toContain("max-md:");
    }
    // The tabs are drawn 36 px tall, to leave a phone on its side room for a card: a tap lands on 44 px of them.
    for (const tab of screen.getAllByTestId("tasks-tab")) expect(tab, tab.textContent!).toHaveClass("tap-target", "min-h-9");
  });

  it("keeps the chosen tab filled in forced colors, where the accent's background is gone", async () => {
    viewport(375, 740);
    const { user } = profile(rowsOfThree());
    await loaded();
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    await user.click(tabs[3]);
    expect(tabs.map((tab) => tab.classList.contains("forced-colors:bg-[color:Highlight]"))).toEqual([false, false, false, true, false]);
  });

  it("keeps the columns off screen out of Tab and the screen reader: Tab from a tab goes into its own column", async () => {
    viewport(375, 740);
    const { user } = profile(rowsOfThree());
    await loaded();
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    const inert = () => [...screen.getByTestId("tasks-board").querySelectorAll("[data-board-column]")].map((panel) => panel.hasAttribute("inert"));
    expect(inert()).toEqual([false, true, true, true, true]);
    await user.click(tabs[3]);
    expect(inert()).toEqual([true, true, true, false, true]);
    // What Tab can reach on the board (user-event's Tab does not know inert; tasks-board.spec.ts presses the real one).
    const reachable = [...screen.getByTestId("tasks-board").querySelectorAll("button, a[href]")].filter((el) => !el.closest("[inert]"));
    expect(new Set(reachable.map((el) => el.closest("[data-testid=board-card]")?.getAttribute("data-card-id")))).toEqual(new Set(["ci"]));
  });

  it("a tab's slide past other columns keeps its tab chosen, and its column out of inert, all the way", async () => {
    viewport(375, 740);
    const { user } = profile(rowsOfThree());
    await loaded();
    const board = screen.getByTestId("tasks-board");
    Object.defineProperty(board, "clientWidth", { configurable: true, value: 375 });
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    await user.click(tabs[3]);
    // The slide on its way, over Running: Done stays chosen.
    act(() => { board.scrollLeft = 375; board.dispatchEvent(new Event("scroll")); });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    expect(tabs[3]).toHaveAttribute("aria-selected", "true");
    expect(column("done")).not.toHaveAttribute("inert");
    act(() => { board.scrollLeft = 375 * 3; board.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(tabs[3]).toHaveAttribute("aria-selected", "true"));
    // Then a swipe of the person's own chooses where it ends.
    act(() => { board.dispatchEvent(new Event("pointerdown", { bubbles: true })); board.scrollLeft = 375; board.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(tabs[1]).toHaveAttribute("aria-selected", "true"));
  });

  it("the arrow keys to another column choose its tab and take the focus there", async () => {
    viewport(375, 740);
    const { user } = profile(rowsOfThree());
    await loaded();
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    within(column("queued")).getByTestId("board-card-open").focus();
    await user.keyboard("{ArrowRight}");
    expect(tabs[1]).toHaveAttribute("aria-selected", "true");
    expect(column("running")).not.toHaveAttribute("inert");
    expect(document.activeElement?.closest("[data-testid=board-card]")).toHaveAttribute("data-card-id", "relay");
  });

  it("a swipe to another column chooses its tab, on a page opened before its cards were read", async () => {
    // The page draws the board only once the cards are read, after its first render: the swipe is heard on the board
    // it draws then (tasks-board.spec.ts, 3 runs in 10 on a Mac: the tab stayed on Running with Done on screen).
    viewport(375, 740);
    profile(rowsOfThree());
    await loaded();
    const board = screen.getByTestId("tasks-board");
    Object.defineProperty(board, "clientWidth", { configurable: true, value: 375 });
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    act(() => { board.scrollLeft = 375 * 3; board.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(tabs[3]).toHaveAttribute("aria-selected", "true"));
    act(() => { board.scrollLeft = 375; board.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(tabs[1]).toHaveAttribute("aria-selected", "true"));
  });

  it("a swipe to another column brings its tab into view in the tab row", async () => {
    // Six tabs of about 80 px don't fit a 375 px row: after a swipe to the last column its tab was off screen.
    viewport(375, 740);
    profile(rowsOfThree());
    await loaded();
    const board = screen.getByTestId("tasks-board");
    Object.defineProperty(board, "clientWidth", { configurable: true, value: 375 });
    const tabs = within(screen.getByRole("tablist", { name: "Columns" })).getAllByRole("tab");
    const shown = tabs.map((tab) => (tab.scrollIntoView = vi.fn()));
    act(() => { board.scrollLeft = 375 * 4; board.dispatchEvent(new Event("scroll")); });
    await waitFor(() => expect(tabs[4]).toHaveAttribute("aria-selected", "true"));
    expect(shown[4]).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest", inline: "nearest" }));
    expect(shown.filter((call, i) => i !== 4 && call.mock.calls.length)).toHaveLength(0);
    // A scroll that stays on the same column leaves the tab row alone.
    act(() => { board.scrollLeft = 375 * 4 + 10; board.dispatchEvent(new Event("scroll")); });
    await new Promise((done) => requestAnimationFrame(() => done(undefined)));
    expect(shown[4]).toHaveBeenCalledTimes(1);
  });
});

describe("the way to the board, above the chat list", () => {
  it("is there only when the profile has a card, with the number of tasks still going", async () => {
    let rows: CardIndexRow[] = [];
    const { engine } = renderApp(<SidebarTasks active={false} onOpen={() => {}} />);
    engine.on("statusCardIndex", () => rows);
    await waitFor(() => expect(engine.callsTo("statusCardIndex").length).toBeGreaterThan(0));
    expect(screen.queryByTestId("sidebar-tasks")).not.toBeInTheDocument();

    rows = rowsOfThree();
    act(() => engine.messages("link-1", [{ linkId: "link-1", id: rows[0].id, text: "", sender: "peer", timestamp: 1, via: "datalink", card: rows[0].card } as StoredMessage]));
    const entry = await screen.findByTestId("sidebar-tasks");
    expect(entry).toHaveAccessibleName("Tasks, 2 active");
    expect(within(entry).getByTestId("sidebar-tasks-summary")).toHaveTextContent("2 active");
  });

  it("with nothing going says so, and still leads to the finished tasks", async () => {
    const { engine } = renderApp(<SidebarTasks active onOpen={() => {}} />);
    engine.on("statusCardIndex", () => [row("link-1", task({ status: "done" }))]);
    act(() => engine.update({}));
    // The first question went before the test could answer: a chat's change asks again.
    act(() => engine.messages("link-1", [{ linkId: "link-1", id: "x", text: "", sender: "peer", timestamp: 1, via: "datalink", card: task() } as StoredMessage]));
    const entry = await screen.findByTestId("sidebar-tasks");
    expect(entry).toHaveAccessibleName("Tasks");
    expect(entry).toHaveAttribute("aria-current", "page");
    expect(within(entry).getByTestId("sidebar-tasks-summary")).toHaveTextContent("Nothing running");
  });

  it("reads the index once while the engine starts, though its chats and groups arrive in several states; one that comes later asks once more", async () => {
    const answers: (() => void)[] = [];
    const rows = [row("link-1", task({ id: "relay" }))];
    fakeEngine.on("statusCardIndex", () => new Promise<CardIndexRow[]>((done) => answers.push(() => done(rows))));
    const { engine } = renderApp(<SidebarTasks active={false} onOpen={() => {}} />);
    const reads = () => engine.callsTo("statusCardIndex").length;
    const settled = () => act(() => new Promise((done) => setTimeout(done, 300)));
    await waitFor(() => expect(reads()).toBe(1));
    // The engine starting: its links, then more of them, then its groups, before it answers the first question.
    act(() => engine.update({ links: [linkView({ id: "link-1" })] }));
    act(() => engine.update({ links: [linkView({ id: "link-1" }), linkView({ id: "link-2" })] }));
    act(() => engine.update({ groups: [groupView({ id: "g1" })] }));
    await settled();
    expect(reads()).toBe(1);
    act(() => answers.shift()!());
    await screen.findByTestId("sidebar-tasks");
    await settled();
    expect(reads()).toBe(1);

    // A chat that comes after the answer asks again; two more while that question waits ask once more, not twice.
    act(() => engine.update({ links: [linkView({ id: "link-1" }), linkView({ id: "link-2" }), linkView({ id: "link-3" })] }));
    await waitFor(() => expect(reads()).toBe(2));
    act(() => engine.update({ groups: [groupView({ id: "g1" }), groupView({ id: "g2" })] }));
    act(() => engine.update({ groups: [groupView({ id: "g1" }), groupView({ id: "g2" }), groupView({ id: "g3" })] }));
    await settled();
    expect(reads()).toBe(2);
    act(() => answers.shift()!());
    await waitFor(() => expect(reads()).toBe(3));
    act(() => answers.shift()!());
    await settled();
    expect(reads()).toBe(3);
  });

  it("reads the cards once at start, and again only when a chat's cards change, not for every message of a bot's chat", async () => {
    const sent = row("link-1", task({ id: "relay" }));
    let rows = [sent];
    fakeEngine.on("statusCardIndex", () => rows);
    const { engine } = renderApp(<SidebarTasks active={false} onOpen={() => {}} />);
    await screen.findByTestId("sidebar-tasks");
    const reads = () => engine.callsTo("statusCardIndex").length;
    const settled = () => act(() => new Promise((done) => setTimeout(done, 300)));
    const text = (id: string) => ({ linkId: "link-1", id, text: "hi", sender: "peer", timestamp: NOW, via: "datalink" }) as StoredMessage;
    const card = { linkId: "link-1", id: sent.id, text: "", sender: "peer", timestamp: sent.timestamp, via: "datalink", card: sent.card } as StoredMessage;
    expect(reads()).toBe(1);

    // The whole history the engine posts at start, then texts in the bot's chat: its cards are the ones read.
    act(() => engine.messages("link-1", [card, text("t1")]));
    act(() => engine.messages("link-1", [card, text("t1"), text("t2")]));
    await settled();
    expect(reads()).toBe(1);

    // The bot edits its card: read again.
    rows = [{ ...sent, card: task({ id: "relay", status: "done" }), editedAt: NOW }];
    act(() => engine.messages("link-1", [{ ...card, card: rows[0].card, edit: { seq: 1, at: NOW, history: [] } }, text("t1"), text("t2")]));
    await waitFor(() => expect(screen.getByTestId("sidebar-tasks")).toHaveAccessibleName("Tasks"));
    expect(reads()).toBe(2);
  });

  it("reads the cards again for a card that comes in a group the tab holds no list of, from what changed only", async () => {
    // The extension's peer sends a tab only what changes in a group it does not show, not the group's newest page.
    const sent = row("group:g1", task({ id: "relay" }));
    let rows = [sent];
    fakeEngine.on("statusCardIndex", () => rows);
    const { engine } = renderApp(<SidebarTasks active={false} onOpen={() => {}} />);
    await screen.findByTestId("sidebar-tasks");
    const reads = () => engine.callsTo("statusCardIndex").length;
    const settled = () => act(() => new Promise((done) => setTimeout(done, 300)));
    const text = (id: string) => ({ linkId: "group:g1", id, text: "hi", sender: "peer", timestamp: NOW, via: "datalink" }) as StoredMessage;
    const changes = (messages: StoredMessage[], deleted: string[] = []) => act(() => engine.emit({ kind: "message-changes", linkId: "group:g1", messages, deleted }));
    expect(reads()).toBe(1);

    // Texts, and the card the index has as it is: nothing to read.
    changes([text("t1")]);
    changes([{ linkId: "group:g1", id: sent.id, text: "", sender: "peer", timestamp: sent.timestamp, via: "datalink", card: sent.card } as StoredMessage]);
    changes([], ["t1"]);
    await settled();
    expect(reads()).toBe(1);

    // A new card: read again, and shown.
    const next = row("group:g1", task({ id: "second" }));
    rows = [sent, next];
    changes([{ linkId: "group:g1", id: next.id, text: "", sender: "peer", timestamp: next.timestamp, via: "datalink", card: next.card } as StoredMessage]);
    await waitFor(() => expect(reads()).toBe(2));
    await waitFor(() => expect(screen.getByTestId("sidebar-tasks")).toHaveAccessibleName("Tasks, 2 active"));

    // The card deleted: read again.
    rows = [next];
    changes([], [sent.id]);
    await waitFor(() => expect(reads()).toBe(3));
  });

  it("reads, at each engine state, only the chats, groups and members its cards name, not every chat and every member", async () => {
    // A profile in a large group with no card and many chats with no bot, beside a bot that posts in its chat and in a
    // group. Each read of a member list or a contact's identities is counted.
    const read = { members: 0, identities: 0 };
    const counted = <T extends object>(view: T, field: keyof typeof read, value: unknown): T =>
      Object.defineProperty(view, field, { enumerable: true, configurable: true, get: () => { read[field]++; return value; } });
    const large = counted(groupView({ id: "large", name: "Large", status: "active" }), "members",
      Array.from({ length: 300 }, (_, i) => ({ key: `large-member-${i}`, me: i === 0, nick: `Member ${i}` })));
    const crew = groupView({ id: "g1", name: "Sala de Máquinas", status: "active", memberLinks: { "link-1": "hermes-key" },
      members: [{ key: "me-key", me: true, nick: "Me" }, { key: "hermes-key", me: false, nick: "Hermes One" }] as never });
    const links = [linkView({ id: "link-1", peerPubKeyZ32: PEER, peerNick: "Coordinator" }),
      ...Array.from({ length: 50 }, (_, i) => counted(linkView({ id: `link-other-${i}`, peerPubKeyZ32: `other${i}` }), "identities", undefined))];
    fakeEngine.on("statusCardIndex", () => [
      row("link-1", task({ id: "relay" })),
      row("group:g1", task({ id: "relay" }), { member: "hermes-key" }),
      row("group:g1", task({ id: "docs", status: "queued" }), { member: "hermes-key" }),
    ]);
    const { engine } = renderApp(<SidebarTasks active={false} onOpen={() => {}} />);
    act(() => engine.update({ links, groups: [large, crew] }));
    // Hermes in the group is the Coordinator of the 1:1 chat: its relay task in both is one, beside the docs task.
    await waitFor(() => expect(screen.getByTestId("sidebar-tasks")).toHaveAccessibleName("Tasks, 2 active"));
    read.members = 0;
    read.identities = 0;

    // The engine sends its whole state anew on every change (up to 20 a second while a file moves): nothing on the
    // board changed, and the large group's members and the other chats' identities are not read for it.
    for (let i = 0; i < 20; i++) act(() => engine.update({ links: [...links], groups: [large, crew] }));
    expect(read).toEqual({ members: 0, identities: 0 });
    expect(screen.getByTestId("sidebar-tasks")).toHaveAccessibleName("Tasks, 2 active");
  });
});
