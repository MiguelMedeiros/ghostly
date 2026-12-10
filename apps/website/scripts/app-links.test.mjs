import { test } from "node:test";
import assert from "node:assert/strict";
import { appLinks } from "../lib/appLinks.ts";

// An app page (components/apps/AppPage.tsx) names its links. The repository comes from the store's listing, which its
// maintainers reviewed; the homepage from the publisher's manifest (lib/storeRead.ts). Under Source, only the first.

const repo = "https://github.com/maker/app";
const homepage = "https://app.example";

test("Source is the listing's repository, even when the manifest names a homepage", () => {
  assert.deepEqual(appLinks({ repo, homepage }), { source: repo, website: homepage });
  assert.deepEqual(appLinks({ repo }), { source: repo, website: undefined });
});

test("a homepage alone is the app's website, not its source", () => {
  assert.deepEqual(appLinks({ homepage }), { source: undefined, website: homepage });
  assert.deepEqual(appLinks({}), { source: undefined, website: undefined });
});

test("a homepage that is the repository shows once, as Source", () => {
  assert.deepEqual(appLinks({ repo, homepage: repo }), { source: repo, website: undefined });
});

test("the repository written another way is still the repository: trailing slash, host case, default port", () => {
  for (const homepage of [`${repo}/`, "https://GitHub.com/maker/app", "https://github.com:443/maker/app"]) {
    assert.deepEqual(appLinks({ repo, homepage }), { source: repo, website: undefined }, homepage);
  }
  assert.deepEqual(appLinks({ repo: `${repo}/`, homepage: repo }), { source: `${repo}/`, website: undefined });
});

test("another page on the same host, or a homepage that isn't a URL, stays under Website", () => {
  for (const homepage of ["https://github.com/maker/app/wiki", "https://github.com/maker", "http://github.com/maker/app", "not a url"]) {
    assert.deepEqual(appLinks({ repo, homepage }), { source: repo, website: homepage }, homepage);
  }
});
