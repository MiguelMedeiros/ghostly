import { screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { saveSession } from "../../lib/storage";
import type { ChatSession } from "../../lib/types";
import { Services } from "../../pages/Services";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

// covers: services.add

/*
 * A block also stops the apps you share (the engine neither advertises nor serves them to a blocked contact; its grant
 * is kept for an unblock). The Services page says so: a blocked contact is not counted among those an app is shared
 * with, and its line in People says it is blocked.
 */

const ANA = "a".repeat(52), BOB = "b".repeat(52);
const chat = (id: string, key: string, label: string): ChatSession => ({ id, profile: "paired-chat/1", mySeedB64: `seed-${id}`, peerPubKeyB64: key, encKeyB64: "enc", label, messages: [], createdAt: 1 });
const notes = { id: "notes", name: "Notes", target: "localhost:9000", enabled: true, requests: 0, createdAt: 1 };

beforeEach(() => {
  fakeEngine.features = { ...fakeEngine.features, shareLocalServices: true };
  saveSession(chat("ana", ANA, "Ana"));
  saveSession(chat("bob", BOB, "Bob"));
});

afterEach(() => {
  fakeEngine.features = { ...fakeEngine.features, shareLocalServices: false };
  fakeEngine.update({ settings: { blockedContacts: undefined }, services: [] });
  localStorage.clear();
});

describe("Services → Your apps, with a contact you blocked", () => {
  it("counts only the contacts it still reaches, and says in People which one is blocked", async () => {
    fakeEngine.update({ services: [{ ...notes, sharedWith: [ANA, BOB] }], settings: { blockedContacts: [BOB] } });
    const { user } = renderApp(<Services />, { route: "/services" });
    const card = await screen.findByTestId("service-item");
    expect(await within(card).findByText("Shared with 1 contact")).toBeTruthy();

    await user.click(within(card).getByTestId("service-people"));
    const rows = within(card).getAllByTestId("service-grant");
    const bob = rows.find((row) => within(row).queryByText("Bob"))!;
    const ana = rows.find((row) => within(row).queryByText("Ana"))!;
    expect(within(bob).getByTestId("service-grant-blocked")).toHaveTextContent("Blocked: reaches none of your apps");
    expect(within(ana).queryByTestId("service-grant-blocked")).toBeNull();
    // The grant stays (an unblock gives it back), so its switch still says it is on.
    expect(within(bob).getByRole("switch")).toBeChecked();
    // A screen reader hears it on the switch too.
    expect(within(bob).getByRole("switch")).toHaveAccessibleDescription("Blocked: reaches none of your apps");
    expect(within(ana).getByRole("switch")).not.toHaveAccessibleDescription();
  });

  it("an app shared only with a blocked contact reads as shared with nobody, and again with them once unblocked", async () => {
    fakeEngine.update({ services: [{ ...notes, sharedWith: [BOB] }], settings: { blockedContacts: [BOB] } });
    renderApp(<Services />, { route: "/services" });
    const card = await screen.findByTestId("service-item");
    expect(await within(card).findByText("Not shared with anyone yet")).toBeTruthy();

    fakeEngine.update({ settings: { blockedContacts: undefined } });
    expect(await within(card).findByText("Shared with 1 contact")).toBeTruthy();
  });
});
