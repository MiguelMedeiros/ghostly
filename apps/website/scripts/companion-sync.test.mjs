// covers: devices.companion.app, headless.companion
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { headerRows } from "./wisp-header.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const file = (path) => readFileSync(resolve(root, path), "utf8");

// Release 1.15 ships companion sync at both ends: the CLI's `ghostly companion` and the app's Profile, Companion sync.
// The site renders WISP 07's header on /wisps/07-companion-sync and its Availability on /wisps, so neither may still
// say the CLI mode and the app's pairing are to come.
test("while the CLI and the app pair a companion, WISP 07's header says companion sync is built and available", () => {
  assert.match(file("packages/cli/src/commands/general.ts"), /"companion on": \{/, "the CLI has companion on");
  assert.match(file("apps/ui/src/pages/Profile.tsx"), /<CompanionSyncSection\b/, "Profile mounts CompanionSyncSection");
  const header = Object.fromEntries(headerRows(file("docs/wisps/07-companion-sync.md")));
  assert.equal(header.Availability, "Available");
  for (const field of ["Implementation", "Notes"]) {
    assert.doesNotMatch(header[field], /not built|in progress|await(?:s|ing)? maintainer review/i, `${field}: ${header[field]}`);
  }
});
