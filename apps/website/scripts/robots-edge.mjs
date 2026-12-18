// Splits a served robots.txt into what the edge put in front of it and what app/robots.ts generates, and fails when
// the app's part is missing or changed. `node scripts/robots-edge.mjs [url or file]` (default: the live site).
// The edge's lines are Cloudflare's managed robots.txt, a list Cloudflare keeps changing: this prints them and does
// not compare them with anything.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

export const LIVE = "https://ghostly.tools/robots.txt";

/** The app's robots.txt: app/robots.ts (Node strips its types) through the function Next serves it with. */
export async function appRobots() {
  const { resolveRobots } = createRequire(import.meta.url)("next/dist/build/webpack/loaders/metadata/resolve-route-data.js");
  const { default: robots } = await import(new URL("../app/robots.ts", import.meta.url).href);
  return resolveRobots(robots());
}

/** `edge`: the lines before the app's text; `app`: whether the served text ends with exactly the app's text. */
export function splitRobots(served, app) {
  const body = served.replace(/\r\n/g, "\n").trimEnd();
  const own = app.trimEnd();
  if (!body.endsWith(own)) return { app: false, edge: body };
  const edge = body.slice(0, body.length - own.length).trimEnd();
  // A group is a run of User-agent lines and the rules under it; the next User-agent after a rule starts another.
  const blocked = [];
  const signals = [];
  let agents = [];
  let inRules = false;
  for (const line of edge.split("\n")) {
    const at = line.indexOf(":");
    if (line.trim().startsWith("#") || at < 0) continue;
    const key = line.slice(0, at).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    if (key === "user-agent") {
      if (inRules) agents = [];
      inRules = false;
      agents.push(value);
      continue;
    }
    inRules = true;
    if (key === "disallow" && value === "/") blocked.push(...agents.filter((agent) => !blocked.includes(agent)));
    if (key === "content-signal") signals.push(`${agents.join(", ")}: ${value}`);
  }
  return { app: true, edge, blocked, signals };
}

async function main() {
  const from = process.argv[2] ?? LIVE;
  let served;
  if (/^https?:\/\//.test(from)) {
    const res = await fetch(from);
    if (!res.ok) {
      console.error(`${from} answered ${res.status}.`);
      process.exit(1);
    }
    served = await res.text();
  } else served = readFileSync(from, "utf8");
  const app = await appRobots();
  const found = splitRobots(served, app);
  if (!found.app) {
    console.error(`${from} does not end with the robots.txt app/robots.ts generates:\n\n${app}`);
    process.exit(1);
  }
  console.log(`${from} ends with app/robots.ts's rules.`);
  if (!found.edge) return console.log("Nothing in front of them: the edge adds no rules.");
  console.log(`In front of them, from the edge: ${found.signals.join("; ") || "no Content-Signal"}.`);
  console.log(`Disallowed from every page by the edge (${found.blocked.length}): ${found.blocked.join(", ")}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
