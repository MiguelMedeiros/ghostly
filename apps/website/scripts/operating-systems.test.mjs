import { test } from "node:test";
import assert from "node:assert/strict";
import { OPERATING_SYSTEMS, assetNames } from "../lib/release.ts";

// Every page's SoftwareApplication JSON-LD (app/layout.tsx) names the systems the app runs on, and search engines' app
// cards show them. Each installer a release carries is one of them; the web app and the browser extension are "Web".
const systemOf = {
  macArm: "macOS",
  macIntel: "macOS",
  windowsExe: "Windows",
  windowsMsi: "Windows",
  linuxDeb: "Linux",
  linuxAppImage: "Linux",
  androidApk: "Android",
  extensionZip: "Web",
};

const listed = OPERATING_SYSTEMS.split(", ");

test("every installer the site offers names a system", () => {
  for (const key of Object.keys(assetNames("1.0.0"))) assert.ok(systemOf[key], `no system for the installer ${key}`);
});

test("the structured data names each installer's system, and only those", () => {
  assert.deepEqual([...listed].sort(), [...new Set(Object.values(systemOf))].sort());
});
