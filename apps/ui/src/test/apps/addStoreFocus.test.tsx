import { screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AddAppDialog } from "../../components/apps/AddAppDialog";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";
import type { AppStorePreview, AppStoreSummary } from "@ghostly/browser/engine/apps";

// covers: apps.page

const STORE = "https://raw.githubusercontent.com/g/s/HEAD/ghostly-store.json";

const preview = () => ({ key: "s", fingerprint: "abcd efgh ijkl mnop", url: STORE, name: "Ghostly", kind: "curated" as const,
  sequence: 1, expires: 2_000_000_000, expired: false, apps: 1 });

afterEach(() => { vi.restoreAllMocks(); });

describe("Add, a store's link", () => {
  it("by keyboard on Check: the focus goes to the store's Cancel, not to the page", async () => {
    fakeEngine.on("appStorePreview", preview);
    const { user } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />);
    await user.type(screen.getByTestId("apps-add-url"), STORE);
    // Tab to Check, and Enter on it: the button goes as the store's question comes.
    await user.tab();
    await user.tab();
    expect(screen.getByTestId("apps-add-check")).toHaveFocus();
    await user.keyboard("{Enter}");
    const question = await screen.findByTestId("apps-add-store");
    expect(document.activeElement?.closest("[data-testid=apps-add-dialog]")).not.toBeNull();
    expect(within(question).getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("by a click on Check: the same", async () => {
    fakeEngine.on("appStorePreview", preview);
    const { user } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />);
    await user.type(screen.getByTestId("apps-add-url"), STORE);
    await user.click(screen.getByTestId("apps-add-check"));
    const question = await screen.findByTestId("apps-add-store");
    expect(within(question).getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("by Enter in the field: the focus stays in the field", async () => {
    fakeEngine.on("appStorePreview", preview);
    const { user } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />);
    await user.type(screen.getByTestId("apps-add-url"), `${STORE}{Enter}`);
    await screen.findByTestId("apps-add-store");
    expect(screen.getByTestId("apps-add-url")).toHaveFocus();
  });

  it("says the store found to a screen reader, its name and how many apps it lists", async () => {
    fakeEngine.on("appStorePreview", preview);
    const { user } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />);
    expect(screen.getByTestId("apps-add-store-said")).toHaveAttribute("role", "status");
    expect(screen.getByTestId("apps-add-store-said")).toBeEmptyDOMElement();
    await user.type(screen.getByTestId("apps-add-url"), `${STORE}{Enter}`);
    await screen.findByTestId("apps-add-store");
    expect(screen.getByTestId("apps-add-store-said")).toHaveTextContent("\u2068Ghostly\u2069. 1 app");
    // An edit drops the store's question, and what was said with it.
    await user.type(screen.getByTestId("apps-add-url"), "x");
    expect(screen.getByTestId("apps-add-store-said")).toBeEmptyDOMElement();
  });

  it("isolates the store's own name in what it says: in Arabic its punctuation stays with it, as on the Apps page", async () => {
    fakeEngine.on("appStorePreview", () => ({ ...preview(), name: "Hunt Store!", apps: 2 }));
    const { user } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={() => {}} />, { language: "ar" });
    await user.type(screen.getByTestId("apps-add-url"), `${STORE}{Enter}`);
    await screen.findByTestId("apps-add-store");
    expect(screen.getByTestId("apps-add-store-said").textContent).toBe("\u2068Hunt Store!\u2069. تطبيقان");
  });
});

describe("Add, the link of a store the person has already", () => {
  const held = (sequence: number, heldSequence?: number) => (): AppStorePreview => ({ ...preview(), sequence, held: heldSequence === undefined ? {} : { sequence: heldSequence } });
  const check = async (answer: () => AppStorePreview) => {
    const added: unknown[] = [];
    fakeEngine.on("appStorePreview", answer).on("appStoreAdd", (params) => { added.push(params); return {} as AppStoreSummary; });
    const onStoreAdded = vi.fn();
    const { user, unmount } = renderApp(<AddAppDialog onClose={() => {}} onStoreAdded={onStoreAdded} />);
    await user.type(screen.getByTestId("apps-add-url"), STORE);
    await user.click(screen.getByTestId("apps-add-check"));
    const card = await screen.findByTestId("apps-add-store");
    return { card, user, added, onStoreAdded, unmount };
  };

  it("the same index: says it is on the Apps page, with Close and no Add store", async () => {
    const { card, onStoreAdded } = await check(held(5, 5));
    expect(within(card).getByTestId("apps-add-store-held")).toHaveTextContent("You have this store already: it is on your Apps page.");
    expect(onStoreAdded).not.toHaveBeenCalled();
    expect(within(card).queryByTestId("apps-add-store-confirm")).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Add store" })).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Close" })).toHaveFocus();
    // The focus on Close says nothing of why: the screen reader hears it with the store.
    expect(screen.getByTestId("apps-add-store-said")).toHaveTextContent("\u2068Ghostly\u2069. 1 app. You have this store already: it is on your Apps page.");
  });

  it("another index under the held sequence: says the store signed two lists, not that it is the one held, and offers nothing to add", async () => {
    const { card, onStoreAdded, added } = await check(() => ({ ...preview(), sequence: 5, held: { sequence: 5, equivocation: true } }));
    // The engine marked the held store: the Apps page reads its stores again, and nothing is added.
    expect(onStoreAdded).toHaveBeenCalledTimes(1);
    expect(added).toEqual([]);
    const line = within(card).getByTestId("apps-add-store-held");
    expect(line).toHaveTextContent("This link holds a different copy of this store under the same number: the store signed two different lists. Ghostly kept yours.");
    expect(line).not.toHaveTextContent("You have this store already");
    expect(within(card).queryByTestId("apps-add-store-confirm")).not.toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Close" })).toHaveFocus();
  });

  it("an older index: says it is an older copy, and offers nothing to add", async () => {
    const { card } = await check(held(4, 5));
    expect(within(card).getByTestId("apps-add-store-held")).toHaveTextContent("This is an older copy of a store you have. Yours is newer and stays as it is.");
    expect(within(card).queryByTestId("apps-add-store-confirm")).not.toBeInTheDocument();
  });

  it("a newer index: Update store takes it", async () => {
    const { card, user, added, onStoreAdded } = await check(held(6, 5));
    expect(within(card).getByTestId("apps-add-store-held")).toHaveTextContent("You have this store already. This link holds a newer copy of it.");
    expect(within(card).getByTestId("apps-add-store-confirm")).toHaveTextContent("Update store");
    await user.click(within(card).getByTestId("apps-add-store-confirm"));
    expect(added).toEqual([{ url: STORE, key: "s" }]);
    expect(onStoreAdded).toHaveBeenCalled();
  });

  it("a newer index at a copy elsewhere: names the copy's host, which the store is read from at each refresh while its own link is behind", async () => {
    const copy = "https://cdn.jsdelivr.net/gh/g/s@0123456789abcdef0123456789abcdef01234567/ghostly-store.json";
    const { card, unmount: done } = await check(() => ({ ...held(6, 5)(), url: copy }));
    expect(card).toHaveTextContent("Ghostly reads it from cdn.jsdelivr.net, which learns your IP address.");
    done();
    // An index that is not taken is read from nowhere: no such line.
    for (const answer of [held(5, 5), held(4, 5)]) {
      const { card: other, unmount } = await check(answer);
      expect(other).not.toHaveTextContent("Ghostly reads it from");
      unmount();
    }
  });

  it("an older copy of a store the person removed (or another under the number last taken): says so, and offers nothing to add", async () => {
    for (const refused of ["rollback", "equivocation"] as const) {
      const { card, added, unmount } = await check(() => ({ ...preview(), sequence: 4, refused }));
      expect(within(card).getByTestId("apps-add-store-held")).toHaveTextContent("You removed this store when its list was newer than this copy. To add it again, use a link to its newest list.");
      // Nor where it would be read from: it is not added.
      expect(card).not.toHaveTextContent("raw.githubusercontent.com");
      expect(within(card).queryByTestId("apps-add-store-confirm"), refused).not.toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "Close" })).toHaveFocus();
      expect(added).toEqual([]);
      unmount();
    }
  });

  it("a store not held (or removed): Add store as before, with no such line", async () => {
    const { card } = await check(preview);
    expect(within(card).queryByTestId("apps-add-store-held")).not.toBeInTheDocument();
    expect(within(card).getByTestId("apps-add-store-confirm")).toHaveTextContent("Add store");
  });
});
