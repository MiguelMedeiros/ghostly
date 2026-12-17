import { test } from "node:test";
import assert from "node:assert/strict";
import { appRobots, splitRobots } from "./robots-edge.mjs";

// What the site's own route answers; launch-checklist.spec.ts reads the same lines from a running server.
const APP = `User-Agent: *
Allow: /

User-Agent: AhrefsBot
User-Agent: SemrushBot
Allow: /
Crawl-delay: 10

Sitemap: https://ghostly.tools/sitemap.xml
`;

// The shape of the live answer: the edge's managed block (comments, a Content-Signal, one group per blocked
// crawler) in front of the app's text.
const EDGE = `# As a condition of accessing this website, you agree to abide by the following
# content signals:

User-agent: *
Content-Signal: search=yes,ai-train=no,use=reference
Allow: /

User-agent: Amazonbot
Disallow: /

User-agent: ClaudeBot
Disallow: /

User-agent: Google-Extended
Disallow: /

User-agent: GPTBot
Disallow: /
`;

test("app/robots.ts generates the robots.txt the site serves", async () => {
  assert.equal(await appRobots(), APP);
});

test("a served robots.txt with the edge's block in front: the app's rules are found, the edge's are listed", async () => {
  const found = splitRobots(`${EDGE}\n${APP}`.replace(/\n/g, "\r\n"), await appRobots());
  assert.equal(found.app, true);
  assert.equal(found.edge, EDGE.trimEnd());
  assert.deepEqual(found.blocked, ["Amazonbot", "ClaudeBot", "Google-Extended", "GPTBot"]);
  assert.deepEqual(found.signals, ["*: search=yes,ai-train=no,use=reference"]);
});

test("the app's text alone: nothing from the edge", async () => {
  const found = splitRobots(APP, await appRobots());
  assert.equal(found.app, true);
  assert.equal(found.edge, "");
  assert.deepEqual(found.blocked, []);
});

test("an answer whose app part is missing or changed is refused", async () => {
  const app = await appRobots();
  assert.equal(splitRobots(EDGE, app).app, false);
  assert.equal(splitRobots(`${EDGE}\n${APP.replace("Crawl-delay: 10", "Crawl-delay: 5")}`, app).app, false);
  assert.equal(splitRobots(`${APP}\n${EDGE}`, app).app, false);
});
