// covers: apps.pls-escrow-studio
import { screen, waitFor } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { ESCROW_LIMITS, sanitizeDisplayText, toZ32 } from "@ghostly/core";
import { PlsEscrowStudio } from "../../miniapps/plsEscrowStudio/PlsEscrowStudio";
import { loadStudioLocale } from "../../miniapps/plsEscrowStudio/i18n";
import { fakeEngine } from "../fakeEngine";
import { renderApp } from "../render";

/*
 * The description is the card's title, and the engine keeps 120 code points of it once the hidden characters are gone
 * (`cleanLine`). The field's maxLength and counter counted UTF-16 units: 60 🎨 read "120 / 120" and nothing more went
 * in, though the card holds 120 of them.
 */

const MAX = ESCROW_LIMITS.maxTitleChars;
const SKIN = "👍🏽"; // 2 code points, 4 UTF-16 units
const FAMILY = "👨‍👩‍👧‍👦"; // 7 code points, 11 UTF-16 units

function render() {
  const meKey = toZ32(new Uint8Array(32).fill(61));
  const bobKey = toZ32(new Uint8Array(32).fill(62));
  const propose = vi.fn(async () => ({ escrow: { id: "esc-len" }, messageId: "m-len", cardMessageId: "c-len" }));
  fakeEngine.on("escrowPropose", propose as never);
  fakeEngine.setState({
    settings: { nick: "Ana" } as never,
    groups: [
      {
        id: "grp-len",
        name: "Len",
        profile: "mesh",
        status: "active",
        canSend: true,
        isAdmin: true,
        createdAt: 1,
        lastMessageAt: 1,
        invited: [],
        memberLinks: {},
        members: [
          { key: meKey, role: "admin", me: true, nick: "Ana", online: true, missing: 0 },
          { key: bobKey, role: "member", me: false, nick: "Bob", online: true, missing: 0 },
        ],
      } as never,
    ],
  });
  const view = renderApp(<PlsEscrowStudio chat={{ linkId: "group:grp-len", contactName: "Len" }} onClose={() => {}} />, {
    route: "/group/grp-len",
    language: "en",
  });
  const input = screen.getByTestId("pls-protected-description") as HTMLInputElement;
  const count = screen.getByTestId("pls-protected-description-count");
  return { ...view, input, count, propose };
}

async function paste(text: string) {
  const r = render();
  await r.user.click(r.input);
  await r.user.paste(text);
  return r;
}

async function sentTitle(r: Awaited<ReturnType<typeof paste>>): Promise<string> {
  await r.user.click(screen.getByTestId("pls-protected-submit"));
  await waitFor(() => expect(r.propose).toHaveBeenCalledTimes(1));
  const title = (r.propose.mock.calls[0] as unknown as [{ title: string }])[0].title;
  // The engine keeps all of it: nothing the person saw is cut on the way.
  expect(sanitizeDisplayText(title, MAX)).toBe(title);
  return title;
}

beforeAll(async () => {
  await loadStudioLocale("en");
});

describe("Protected Payment's description counts characters as the engine does", () => {
  it("60 emoji read 60 of 120, and more still go in", async () => {
    const r = await paste("🎨".repeat(60));
    expect(r.count).toHaveTextContent("60 / 120 characters");
    expect(r.input).not.toHaveAttribute("maxLength");
    await r.user.paste("🎨🎨");
    expect(r.count).toHaveTextContent("62 / 120 characters");
  });

  it("takes 120 emoji whole and sends them all", async () => {
    const r = await paste("🎨".repeat(MAX));
    expect(r.input.value).toBe("🎨".repeat(MAX));
    expect(r.count).toHaveTextContent("120 / 120 characters");
    expect(await sentTitle(r)).toBe("🎨".repeat(MAX));
  });

  it("a paste of 121 emoji keeps 120 whole ones", async () => {
    const r = await paste("🎨".repeat(MAX + 1));
    expect(r.input.value).toBe("🎨".repeat(MAX));
    expect(r.count).toHaveTextContent("120 / 120 characters");
    // A keystroke with no room left changes nothing.
    await r.user.type(r.input, "x");
    expect(r.input.value).toBe("🎨".repeat(MAX));
  });

  it("counts a skin-toned emoji as its two code points, and leaves out one that no longer fits whole", async () => {
    const fits = await paste(`${"a".repeat(MAX - 2)}${SKIN}`);
    expect(fits.count).toHaveTextContent("120 / 120 characters");
    expect(await sentTitle(fits)).toBe(`${"a".repeat(MAX - 2)}${SKIN}`);
    fits.unmount();

    const over = await paste(`${"a".repeat(MAX - 1)}${SKIN}`);
    expect(over.input.value).toBe("a".repeat(MAX - 1));
    expect(over.count).toHaveTextContent("119 / 120 characters");
  });

  it("counts a family as its 7 code points and never keeps part of it", async () => {
    const one = await paste(FAMILY);
    expect(one.count).toHaveTextContent("7 / 120 characters");
    one.unmount();

    const over = await paste(`${"a".repeat(MAX - 5)}${FAMILY}`);
    expect(over.input.value).toBe("a".repeat(MAX - 5));
    expect(over.input.value).not.toMatch(/[\u200d\uD800-\uDFFF]/);
    expect(over.count).toHaveTextContent("115 / 120 characters");
  });

  it("a long paste into the middle keeps the text around it and sends what the field shows", async () => {
    const r = render();
    await r.user.click(r.input);
    await r.user.paste("Logo – end");
    r.input.setSelectionRange(5, 5);
    await r.user.paste("🎨".repeat(200));
    expect(r.input.value).toBe(`Logo ${"🎨".repeat(MAX - 10)}– end`);
    expect(r.count).toHaveTextContent("120 / 120 characters");
    expect(await sentTitle(r)).toBe(`Logo ${"🎨".repeat(MAX - 10)}– end`);
  });

  it("does not count the hidden characters the engine drops", async () => {
    const r = await paste(`\u202e${"🎨".repeat(MAX)}`);
    expect(r.count).toHaveTextContent("120 / 120 characters");
    expect(await sentTitle(r)).toBe("🎨".repeat(MAX));
  });
});
