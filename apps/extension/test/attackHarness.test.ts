// covers: services.open
import { request } from "node:http";
import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error: a plain script, shared with test/attacks.mjs and the e2e specs
import { reachedFrom, startAtlas } from "./atlas.mjs";

// test/attacks.mjs decides whether Evil's frame, image, fetch or navigation got through to Atlas with
// `reachedFrom`. These requests go straight to Atlas over loopback, no browser.
const get = (port: number, path: string) =>
  new Promise<void>((resolve, reject) => {
    request({ host: "127.0.0.1", port, path }, (res) => {
      res.resume();
      res.on("end", resolve);
    })
      .on("error", reject)
      .end();
  });

let server: Server | undefined;
afterEach(async () => {
  await new Promise((resolve) => server?.close(resolve));
  server = undefined;
});

describe("the attack harness's view of Atlas", () => {
  it("sees a request tagged in its query, at the root and on a file", async () => {
    const atlas = await startAtlas();
    server = atlas.server;
    await get(atlas.port, "/?from=evil-nav");
    await get(atlas.port, "/pixel.png?from=evil-img");

    expect(atlas.requests.map((r: { path: string }) => r.path)).toEqual(["/", "/pixel.png"]);
    expect(reachedFrom(atlas.requests, "evil-nav")).toBe(true);
    expect(reachedFrom(atlas.requests, "evil-img")).toBe(true);
    expect(reachedFrom(atlas.requests, "evil-iframe")).toBe(false);
  });

  it("sees nothing when no tagged request came", async () => {
    const atlas = await startAtlas();
    server = atlas.server;
    expect(reachedFrom(atlas.requests, "evil-nav")).toBe(false);
    await get(atlas.port, "/style.css");
    expect(reachedFrom(atlas.requests, "evil-nav")).toBe(false);
  });
});
