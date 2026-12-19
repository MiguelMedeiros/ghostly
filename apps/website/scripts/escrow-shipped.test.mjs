import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { headerRows } from "./wisp-header.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const file = (path) => readFileSync(resolve(root, path), "utf8");
const header = () => Object.fromEntries(headerRows(file("docs/wisps/208-pls-escrow.md")));

/** The first released version (oldest `## x.y.z` section of CHANGELOG.md) whose notes match `pattern`, as "x.y". */
function firstRelease(pattern) {
  const sections = file("CHANGELOG.md").split(/^## /m).slice(1);
  const released = sections.filter((s) => /^\d+\.\d+\.\d+\s/.test(s)).reverse();
  return released.find((s) => pattern.test(s))?.match(/^(\d+\.\d+)\./)[1];
}

test("while the CLI has `ghostly escrow` and chats show the escrow card, WISP 208's header says escrows are built and available", () => {
  assert.match(file("packages/cli/src/commands/escrow.ts"), /"escrow propose":/, "the CLI has escrow propose");
  assert.match(file("apps/ui/src/components/EscrowCard.tsx"), /export function EscrowCard\b/, "the app draws the escrow card");
  const rows = header();
  assert.equal(rows.Availability, "Available");
  for (const row of ["Implementation", "Notes"]) assert.doesNotMatch(rows[row] ?? "", /\b(?:in progress|follow in subsequent slices|planned for|remains off)\b/i, `${row}: ${rows[row]}`);
});

test("WISP 208's Notes say Testnet by default and Mainnet behind the off-by-default Mainnet (Beta) toggle, with the releases the changelog names", () => {
  const notes = header().Notes ?? "";
  const escrow = firstRelease(/escrow cards \(`kind: "escrow"`, WISP 208\)/);
  const mainnet = firstRelease(/opt-in \*\*Protected Payments: Mainnet \(Beta\)\*\* toggle/);
  assert.ok(escrow && mainnet, `changelog releases: escrow ${escrow}, Mainnet (Beta) ${mainnet}`);
  assert.match(notes, new RegExp(`Available since ${escrow.replace(".", "\\.")}, Testnet by default`), notes);
  assert.match(notes, new RegExp(`Since ${mainnet.replace(".", "\\.")}, Bitcoin Mainnet only behind the Protected Payments Mainnet \\(Beta\\) toggle, off by default`), notes);
});
