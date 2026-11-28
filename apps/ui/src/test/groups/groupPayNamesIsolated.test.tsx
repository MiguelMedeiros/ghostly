// covers: groups.payments.notes
import { screen, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { GroupMemberView, GroupPayNote } from "@ghostly/browser/shared/types";
import { GroupPaymentCaption, GroupPaymentNote } from "../../components/GroupPaymentNote";
import { groupPayNoteLine } from "../../components/paymentWords";
import { loadLocale, translatorFor } from "../../locales";
import type { Language } from "../../lib/settings";
import { groupView } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * A member's name in a group payment's note, its caption under my own bubble and the line read out: each isolated
 * (U+2068 … U+2069), as every other group line names them. Put in plainly in Arabic, "Bob 🚀" and "Alice!" took the
 * sentence's direction and read "🚀 Bob" and "!Alice".
 */

const ME = "me".padEnd(52, "y"), ALICE = "alice".padEnd(52, "y"), BOB = "bob".padEnd(52, "y");
const NAMES = ["Alice!", "Bob 🚀"];
const member = (patch: Partial<GroupMemberView>): GroupMemberView => ({ key: ME, role: "member", me: false, online: true, missing: 0, ...patch });
const group = groupView({ status: "active", epoch: 1, myKey: ME, members: [member({ key: ME, me: true }), member({ key: ALICE, nick: "Alice!", role: "admin" }), member({ key: BOB, nick: "Bob 🚀" })] });
const note = (patch: Partial<GroupPayNote>): GroupPayNote => ({ id: "req-1", kind: "request", from: BOB, to: ALICE, amount: "21", unit: "sat", decimals: 0, rail: "cashu", test: true, memo: "tacos", createdAt: 1_700_000_000_000, state: "open", ...patch });

/** Every time a name shows in the text, it is between U+2068 and U+2069; and it shows at least once. */
function namesIsolated(text: string, names = NAMES) {
  for (const name of names) {
    const all = text.split(name).length - 1, marked = text.split(`\u2068${name}\u2069`).length - 1;
    expect(all, `${name} in "${text}"`).toBeGreaterThan(0);
    expect(marked, `${name} isolated in "${text}"`).toBe(all);
  }
}

const languages: Language[] = ["ar", "en"];
const inLanguage = (language: Language) => (text: string) => language === "ar" ? /[\u0600-\u06FF]/.test(text) : /[a-z]/.test(text);

describe("member names in a group payment's lines, each isolated", () => {
  it.each(languages)("the note's title and state, in %s", async (language) => {
    renderApp(<GroupPaymentNote note={note({ claims: [BOB] })} group={group} />, { language });
    const ready = inLanguage(language);
    await waitFor(() => expect(ready(screen.getByTestId("group-pay-note-title").textContent!)).toBe(true));
    namesIsolated(screen.getByTestId("group-pay-note-title").textContent!);
    namesIsolated(screen.getByTestId("group-pay-note-state").textContent!);
  });

  it.each(languages)("the caption under my own payment, in %s", async (language) => {
    // A request to the group, paid by a member: the caption names both the one who asked and the one who paid.
    renderApp(<GroupPaymentCaption note={note({ from: "*", to: ALICE, state: "paid", by: BOB })} group={group} />, { language });
    const ready = inLanguage(language);
    await waitFor(() => expect(ready(screen.getByTestId("group-pay-caption").textContent!)).toBe(true));
    namesIsolated(screen.getByTestId("group-pay-caption").textContent!);
  });

  it.each(languages)("the line read out, in %s", async (language) => {
    await loadLocale(language);
    const t = translatorFor(language);
    for (const patch of [{ claims: [BOB] }, { ask: true }, { kind: "payment" as const, state: "sent" as const }, { from: "*", state: "paid" as const, by: BOB }]) {
      namesIsolated(groupPayNoteLine(note(patch), group, t));
    }
  });

  it("names only members: You and a former member are the app's own words", async () => {
    const t = translatorFor("en");
    expect(groupPayNoteLine(note({ from: ME, to: "gone".padEnd(52, "y") }), group, t)).not.toMatch(/[\u2068\u2069]/);
  });
});
