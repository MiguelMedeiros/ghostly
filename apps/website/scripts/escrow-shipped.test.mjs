import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { headerRows } from "./wisp-header.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const file = (path) => readFileSync(resolve(root, path), "utf8");

test("while the CLI has `ghostly escrow` and chats show the escrow card, WISP 208's header says escrows are built and available", () => {
  assert.match(file("packages/cli/src/commands/escrow.ts"), /"escrow propose":/, "the CLI has escrow propose");
  assert.match(file("apps/ui/src/components/EscrowCard.tsx"), /export function EscrowCard\b/, "the app draws the escrow card");
  const header = Object.fromEntries(headerRows(file("docs/wisps/208-pls-escrow.md")));
  assert.equal(header.Availability, "Available");
  for (const row of ["Implementation", "Notes"]) assert.doesNotMatch(header[row] ?? "", /\b(?:in progress|follow in subsequent slices|planned for)\b/i, `${row}: ${header[row]}`);
});
