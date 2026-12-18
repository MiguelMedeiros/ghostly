// covers: app.mobile-layout, payments.escrow.card
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compile } from "@tailwindcss/node";
import { screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { CreateEscrowModal } from "../../components/CreateEscrowModal";
import { ProtectedPaymentsSettings } from "../../components/settings/ProtectedPaymentsSettings";
import { renderApp } from "../render";

/*
 * Settings > Protected Payments' Mainnet (Beta) confirmation pads its layer with the safe area on each side, but its
 * `sm:p-4` set all four sides back to a flat 16px from 640px wide: a phone on its side or a tablet (800x400 with a home
 * bar) had the dialog under the home indicator or the cutout. Create escrow's layer keeps the safe area at `sm`.
 * happy-dom lays nothing out, so this builds the layer's classes with the app's Tailwind and walks the rules in the
 * order the cascade does, to read the padding each side gets on a narrow and a wide screen.
 */
const SRC = join(fileURLToPath(import.meta.url), "../../..");

/** The padding each side of an element with `classes` gets at `width` px, keyboard down. */
const paddingAt = async (classes: string[], width: number) => {
  const compiler = await compile(readFileSync(join(SRC, "index.css"), "utf8"), { base: SRC, onDependency() {} });
  const built = compiler.build(classes);
  const utilities = built.slice(built.indexOf("@layer utilities"));
  // Only the element's own classes: index.css writes rules of its own into the layer. A class under a state (the
  // keyboard's `[data-keyboard=true] .x`) has a selector of its own and is left out.
  const own = new Set(classes.map((name) => `.${name}`));
  const sides = { top: "", right: "", bottom: "", left: "" };
  const open: string[] = [];
  for (const token of utilities.matchAll(/([^{};]+)\{|([^{};]+);|\}/g)) {
    if (token[1] !== undefined) { open.push(token[1].trim()); continue; }
    if (token[2] === undefined) { open.pop(); continue; }
    const selectors = open.slice(1).filter((header) => !header.startsWith("@"));
    const applies = selectors.length === 1 && own.has(selectors[0].replace(/\\(.)/g, "$1")) && open.slice(1).every((header) => {
      if (!header.startsWith("@")) return true;
      const min = /^@media \(width >= (\d+)px\)$/.exec(header);
      return min !== null && width >= Number(min[1]);
    });
    const decl = /^(padding(?:-(top|right|bottom|left))?)\s*:\s*(.+)$/.exec(token[2].trim());
    if (!applies || !decl) continue;
    for (const side of decl[2] ? [decl[2] as keyof typeof sides] : (Object.keys(sides) as (keyof typeof sides)[])) {
      sides[side] = decl[3];
    }
  }
  return sides;
};

const expectSafeAreaOnEverySide = async (layer: HTMLElement) => {
  for (const width of [400, 800]) {
    const sides = await paddingAt([...layer.classList], width);
    for (const side of ["top", "right", "bottom", "left"] as const) {
      expect(`${width}px ${side}: ${sides[side]}`).toMatch(new RegExp(`env\\(safe-area-inset-${side}\\)`));
    }
  }
};

describe("a full-screen dialog's layer on a phone on its side or a tablet", () => {
  it("keeps the Mainnet (Beta) confirmation clear of the cutout and the home bar at 640px and wider", async () => {
    const { user } = renderApp(<ProtectedPaymentsSettings />);
    await user.click(screen.getByTestId("settings-escrow-mainnet-beta"));
    await expectSafeAreaOnEverySide(screen.getByTestId("escrow-mainnet-beta-confirm-dialog").parentElement!);
  });

  it("keeps Create escrow clear of them too", async () => {
    renderApp(<CreateEscrowModal linkId="group:grp_1" onClose={vi.fn()} />);
    await expectSafeAreaOnEverySide(screen.getByTestId("create-escrow-modal").parentElement!);
  });
});
