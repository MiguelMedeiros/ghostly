import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { appRef, canonicalJsonBytes, readAppBundle, seedSigner, signAppRevocation, type AppManifest } from "@ghostly/core";
import type { EngineClientSink } from "@ghostly/browser/engine/server";
import type { RpcResponse } from "@ghostly/browser/shared/rpc";
import { callApi, type ApiContext } from "../src/api";
import { publishApp } from "../src/apps";
import { servedApps, type ServedApp } from "../src/appServe";
import { profilePaths } from "../src/profiles";
import type { Runtime } from "../src/runtime/engine";
import { isolatedNetworkEnv } from "./support/network";
// covers: headless.daemon

/*
 * `app serve` (WISP 1200 § A bot on the other side): a profile serves an app from its signed bundle, chat and name
 * answered by a `--grant` when the manifest asks them (internet and files never granted), and its engine then offers
 * apps/1 with no store. The bundles are the core's test vectors (packages/core/test/vectors/app-bundle.json), and one
 * published here that asks for chat and internet.
 */

type Segment = { hex: string } | { fill: string; size: number };
const vectors = JSON.parse(readFileSync(resolve(import.meta.dirname, "../../core/test/vectors/app-bundle.json"), "utf8")) as {
  valid: { name: string; bytes: Segment[]; read: { digest: string; manifest: AppManifest } }[];
  invalid: { name: string; refusal: string; bytes: Segment[] }[];
};
const bytesOf = (segments: Segment[]) => new Uint8Array(Buffer.concat(segments.map((s) => ("hex" in s ? Buffer.from(s.hex, "hex") : Buffer.alloc(s.size, Number.parseInt(s.fill, 16))))));
const vector = (name: string) => vectors.valid.find((v) => v.name.startsWith(name))!;
/** The key that signed the vectors (packages/core/test/appBundle.test.ts), which alone revokes their versions. */
const publisher = seedSigner(new Uint8Array(createHash("sha256").update("ghostly apps vectors: publisher").digest()));

const dirs: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function profile(apps = false) {
  const dir = mkdtempSync(join(tmpdir(), "ghostly-serve-"));
  dirs.push(dir);
  const ctx = { runtime: { paths: { dir }, apps } } as unknown as ApiContext;
  const file = (name: string, segments: Segment[]) => { const path = join(dir, `${name}.ghostlyapp`); writeFileSync(path, bytesOf(segments)); return path; };
  return { dir, ctx, file };
}

describe("app serve", () => {
  const plain = vector("the entry only"), full = vector("an icon, screenshots");

  it("serves a bundle whose permissions were granted, and keeps what a card needs", async () => {
    const { dir, ctx, file } = profile();
    const m = full.read.manifest;
    expect(m.permissions).toEqual(["chat", "name"]);
    const answer = await callApi(ctx, "app.serve", { bundle: file("full", full.bytes), grant: ["chat", "name"] }) as { served: Record<string, unknown>; offered: boolean; restart?: boolean };
    expect(answer.served).toMatchObject({
      ref: appRef(m.publisher, m.name), title: m.title, version: m.version, sequence: m.sequence, digest: full.read.digest,
      url: m.sources![0], permissions: ["chat", "name"], granted: ["chat", "name"],
    });
    // This engine started before the app was served: apps/1 comes with the next start.
    expect(answer).toMatchObject({ offered: false, restart: true });
    expect(servedApps(dir)).toHaveLength(1);
    expect(statSync(join(dir, "apps.json")).mode & 0o777).toBe(0o600);
    expect(await callApi(ctx, "app.served")).toMatchObject({ apps: [{ ref: answer.served.ref }], offered: false, restart: true });
  });

  it("refuses a permission the manifest asks and no --grant answers, naming it", async () => {
    const { dir, ctx, file } = profile();
    await expect(callApi(ctx, "app.serve", { bundle: file("full", full.bytes), grant: ["chat"] })).rejects.toMatchObject({ code: "confirm", message: expect.stringContaining("--grant name"), details: { missing: ["name"] } });
    await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes) })).rejects.toMatchObject({ code: "confirm", details: { missing: ["chat"] } });
    expect(servedApps(dir)).toEqual([]);
  });

  it("refuses what cannot be granted here, what the app does not ask, and an app that talks to no contact", async () => {
    const { dir, ctx, file } = profile();
    await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat", "internet"] })).rejects.toMatchObject({ code: "refused" });
    await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat", "camera"] })).rejects.toMatchObject({ code: "bad_request" });
    await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat", "name"] })).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("does not ask for name") });
    await expect(callApi(ctx, "app.serve", { bundle: file("alone", vector("a version with no permission").bytes), grant: [] })).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("does not ask for chat") });
    await expect(callApi(ctx, "app.serve", { bundle: file("net", vector("an app that asks for the internet").bytes), grant: [] })).rejects.toMatchObject({ code: "refused" });
    await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"], url: "http://example.org/app.ghostlyapp" })).rejects.toMatchObject({ code: "bad_request" });
    expect(servedApps(dir)).toEqual([]);
  });

  it("refuses to grant files, which no bot is given, even when the manifest asks it", async () => {
    const { dir, ctx, file } = profile();
    const picks = vector("an app that asks for files");
    expect(picks.read.manifest.permissions).toEqual(["chat", "files"]);
    await expect(callApi(ctx, "app.serve", { bundle: file("picks", picks.bytes), grant: ["chat", "files"] })).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("files cannot be granted") });
    expect(servedApps(dir)).toEqual([]);
    const { served } = await callApi(ctx, "app.serve", { bundle: file("picks", picks.bytes), grant: ["chat"] }) as { served: { granted: string[] } };
    expect(served.granted).toEqual(["chat"]);
  });

  it("serves an app that asks for chat and internet with --grant chat alone: internet is never granted here", async () => {
    const { dir, ctx } = profile();
    const read = readAppBundle(bytesOf(plain.bytes));
    if (!read.ok) throw new Error("the entry-only vector does not read");
    const { publisher: _p, files: _f, ghostlyApp: _g, ...draft } = read.bundle.manifest;
    const source = mkdtempSync(join(tmpdir(), "ghostly-serve-net-"));
    const keys = mkdtempSync(join(tmpdir(), "ghostly-serve-key-"));
    dirs.push(source, keys);
    writeFileSync(join(source, "ghostly-app.json"), JSON.stringify({ ...draft, permissions: ["chat", "internet"] }));
    for (const [path, bytes] of read.bundle.files) { mkdirSync(dirname(join(source, path)), { recursive: true }); writeFileSync(join(source, path), bytes); }
    const out = join(keys, "net.ghostlyapp");
    await publishApp(source, join(keys, "publisher.pem"), out, undefined, dir);
    await expect(callApi(ctx, "app.serve", { bundle: out, grant: ["chat", "internet"] })).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("internet cannot be granted") });
    expect(servedApps(dir)).toEqual([]);
    const { served } = await callApi(ctx, "app.serve", { bundle: out, grant: ["chat"] }) as { served: { permissions: string[]; granted: string[] } };
    expect(served).toMatchObject({ permissions: ["chat", "internet"], granted: ["chat"] });
  });

  it("refuses a card url with a query or fragment: a private file's read token would go to contacts", async () => {
    const { dir, ctx, file } = profile();
    const url = "https://raw.githubusercontent.com/ana/chess/main/app.ghostlyapp";
    for (const bad of [`${url}?token=GHSAT0AAAAAACPRIVATEREADTOKEN`, `${url}#top`])
      await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"], url: bad }), bad).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("no query or fragment") });
    expect(servedApps(dir)).toEqual([]);
  });

  it("refuses a card url a contact's app cannot read the bundle from, and never puts one on the card", async () => {
    const { dir, ctx, file } = profile();
    const raw = "https://raw.githubusercontent.com/ana/chess/HEAD/app.ghostlyapp";
    for (const bad of ["https://example.org/app.ghostlyapp", "https://raw.githubusercontent.com:8443/ana/chess/HEAD/app.ghostlyapp", "https://raw.githubusercontent.com/ana/chess/HEAD/my app.ghostlyapp"])
      await expect(callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"], url: bad }), bad).rejects.toMatchObject({ code: "bad_request", message: expect.stringContaining("raw.githubusercontent.com") });
    expect(servedApps(dir)).toEqual([]);
    expect(await callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"], url: raw })).toMatchObject({ served: { url: raw } });
    // Without --url, the manifest's sources a contact's app cannot read from are not the card's link.
    const far = vector("every bound at its limit");
    expect(far.read.manifest.sources!.every((u) => new URL(u).hostname === "example.org")).toBe(true);
    const other = profile();
    const { served } = await callApi(other.ctx, "app.serve", { bundle: other.file("far", far.bytes), grant: ["chat"] }) as { served: Record<string, unknown> };
    expect(served.url).toBeUndefined();
  });

  it("refuses a bundle a client would refuse, with the client's reason", async () => {
    const { dir, ctx, file } = profile();
    for (const bad of vectors.invalid.filter((v) => v.refusal !== "too-large").slice(0, 12))
      await expect(callApi(ctx, "app.serve", { bundle: file("bad", bad.bytes), grant: ["chat"] }), bad.name).rejects.toMatchObject({ code: "refused", details: { reason: bad.refusal } });
    expect(servedApps(dir)).toEqual([]);
  });

  it("takes a newer version of a served app and never an older one", async () => {
    const { dir, ctx, file } = profile();
    const older = vectors.valid.find((v) => v !== full && appRef(v.read.manifest.publisher, v.read.manifest.name) === appRef(full.read.manifest.publisher, full.read.manifest.name) && v.read.manifest.sequence < full.read.manifest.sequence);
    expect(older, "a vector of the same app with a lower sequence").toBeDefined();
    const grantOf = (v: typeof full) => v.read.manifest.permissions.filter((p) => p !== "internet");
    await callApi(ctx, "app.serve", { bundle: file("older", older!.bytes), grant: grantOf(older!) });
    await callApi(ctx, "app.serve", { bundle: file("full", full.bytes), grant: grantOf(full) });
    expect(servedApps(dir).map((a) => a.sequence)).toEqual([full.read.manifest.sequence]);
    await expect(callApi(ctx, "app.serve", { bundle: file("older", older!.bytes), grant: grantOf(older!) })).rejects.toMatchObject({ code: "refused", message: expect.stringContaining("is older") });
    expect(servedApps(dir).map((a) => a.sequence)).toEqual([full.read.manifest.sequence]);
  });

  it("unserve removes an app by its reference or its name", async () => {
    const { dir, ctx, file } = profile(true);
    const { served } = await callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"] }) as { served: { ref: string } };
    await expect(callApi(ctx, "app.unserve", { ref: "nothing" })).rejects.toMatchObject({ code: "not_found" });
    // This engine started while the app was served: it offers apps/1 until the next start.
    expect(await callApi(ctx, "app.unserve", { ref: served.ref.split("/")[1] })).toEqual({ unserved: served.ref, apps: 0, offered: true, restart: true });
    expect(servedApps(dir)).toEqual([]);
    expect(await callApi(ctx, "app.served")).toEqual({ apps: [], offered: true, restart: true });
  });

  it("marks a served version its publisher revoked since, with the reason, and leaves the others as they were", async () => {
    const { ctx, file } = profile();
    const m = full.read.manifest;
    const bundle = file("full", full.bytes);
    await callApi(ctx, "app.serve", { bundle, grant: ["chat", "name"] });
    expect(await callApi(ctx, "app.served")).toMatchObject({ apps: [{ ref: appRef(m.publisher, m.name) }] });
    expect(((await callApi(ctx, "app.served")) as { apps: Record<string, unknown>[] }).apps[0]).not.toHaveProperty("revoked");
    // `app revoke --up-to` writes this beside the bundle it was served from.
    const revocation = await signAppRevocation({ ghostlyRevoke: 1, app: appRef(m.publisher, m.name), upTo: m.sequence, reason: "Leaks the board" }, publisher);
    writeFileSync(join(dirname(bundle), "ghostly-revoke.json"), canonicalJsonBytes([revocation] as never));
    expect(await callApi(ctx, "app.served")).toMatchObject({ apps: [{ ref: appRef(m.publisher, m.name), version: m.version, revoked: true, reason: "Leaks the board" }] });
  });

  it("waits 10 s, not app serve's 60 s, for a ghostly-revoke.json host that never answers, then says whether it is revoked is unknown", async () => {
    const { dir, ctx } = profile();
    const m = full.read.manifest;
    const files = ["https://raw.githubusercontent.com/ana/chess/HEAD/ghostly-revoke.json", "https://cdn.jsdelivr.net/gh/ana/chess@0123456789abcdef0123456789abcdef01234567/ghostly-revoke.json"];
    const app: ServedApp = {
      ref: appRef(m.publisher, m.name), title: m.title, version: m.version, sequence: m.sequence, digest: full.read.digest,
      permissions: ["chat", "name"], granted: ["chat", "name"], servedAt: 1, revocations: files,
    };
    writeFileSync(join(dir, "apps.json"), JSON.stringify([app]));
    // The wait asked is recorded and run short here; the host answers only when it is given up on.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const waits: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => { waits.push(ms); return timeout(20); });
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => new Promise((_, reject) => {
      asked.push(url);
      init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
    }));
    const listed = (await callApi(ctx, "app.served")) as { apps: Record<string, unknown>[] };
    expect(listed.apps).toHaveLength(1);
    expect(listed.apps[0]).not.toHaveProperty("revoked");
    expect(listed.apps[0]!.revocationUnknown).toMatch(/whether its publisher revoked this version is unknown: .* did not answer in 10 s/);
    expect(asked.sort()).toEqual([...files].sort());
    expect(waits).toEqual([10_000, 10_000]);
  });

  it("lists every app when one's ghostly-revoke.json cannot be read, marking only that one, and a missing list as no revocation", async () => {
    const { dir, ctx } = profile();
    const m = full.read.manifest;
    const at = (file: string): ServedApp => ({
      ref: appRef(m.publisher, file), title: m.title, version: m.version, sequence: m.sequence, digest: full.read.digest,
      permissions: ["chat", "name"], granted: ["chat", "name"], servedAt: 1, revocations: [`https://raw.githubusercontent.com/ana/${file}/HEAD/ghostly-revoke.json`],
    });
    writeFileSync(join(dir, "apps.json"), JSON.stringify([at("busy"), at("gone"), at("broken")]));
    vi.stubGlobal("fetch", async (url: string) => (url.includes("/busy/") ? new Response("busy", { status: 503 }) : url.includes("/gone/") ? new Response("no", { status: 404 }) : new Response("[1]", { status: 200 })));
    const { apps } = (await callApi(ctx, "app.served")) as { apps: Record<string, unknown>[] };
    expect(apps.map((a) => a.ref)).toEqual(["busy", "gone", "broken"].map((name) => appRef(m.publisher, name)));
    expect(apps[0]!.revocationUnknown).toContain("whether its publisher revoked this version is unknown");
    expect(apps[1]).not.toHaveProperty("revocationUnknown");
    expect(apps[1]).not.toHaveProperty("revoked");
    expect(apps[2]!.revocationUnknown).toContain("is not a valid ghostly-revoke.json");
    for (const app of apps) expect(app).not.toHaveProperty("revoked");
  });

  it("asks for no restart while the list and the engine agree", async () => {
    const { ctx, file } = profile(true);
    expect(await callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"] })).not.toHaveProperty("restart");
    expect(await callApi(profile().ctx, "app.served")).toEqual({ apps: [], offered: false });
  });
});

describe("the engine of a profile that serves an app", () => {
  const root = mkdtempSync(join(tmpdir(), "ghostly-serve-engine-"));
  const env = { ...isolatedNetworkEnv(), GHOSTLY_WEBRTC: "0" };
  const before: Record<string, string | undefined> = {};
  let runtime: Runtime | undefined;

  beforeAll(async () => {
    for (const [key, value] of Object.entries(env)) { before[key] = process.env[key]; process.env[key] = value; }
    const paths = profilePaths(join(root, "home"), "serves");
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    const bundle = join(root, "app.ghostlyapp");
    writeFileSync(bundle, bytesOf(vector("the entry only").bytes));
    await callApi({ runtime: { paths, apps: false } } as unknown as ApiContext, "app.serve", { bundle, grant: ["chat"] });
    runtime = await (await import("../src/runtime/engine")).startRuntime(paths);
  }, 60_000);

  afterAll(async () => {
    await runtime?.close();
    for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(root, { recursive: true, force: true });
  });

  it("answers the chat calls of apps/1 and still refuses the store's", async () => {
    expect(runtime!.apps).toBe(true);
    const server = runtime!.server;
    const answers = new Map<number, RpcResponse>();
    const page: EngineClientSink = { post: (message) => { if (message.kind === "response") answers.set(message.id, message); } };
    server.attach(page);
    let next = 0;
    const errorOf = async (method: string, params?: unknown) => {
      const request = { kind: "request" as const, id: ++next, method, params } as Parameters<typeof server.handle>[1];
      await server.handle(page, request);
      return answers.get(request.id)?.error;
    };
    try {
      const ref = servedApps(runtime!.paths.dir)[0].ref;
      // Past the apps gate: refused for the chat, which this new profile does not have.
      expect(await errorOf("appId", { linkId: "none", ref })).toBe("No such chat");
      expect(await errorOf("appOpen", { linkId: "none", ref, version: "1.0.0" })).toBe("No such chat");
      for (const method of ["appList", "appStoreList", "appCheckUpdates"]) expect(await errorOf(method, {}), method).toBe("Apps do not run on this client");
    } finally { server.detach(page); }
  });
});

/*
 * A one-shot runs only while the profile has no daemon (a command goes through the daemon whenever one answers), and
 * offers nothing once it exits: whatever its own engine read of the list, apps/1 is offered to no contact, and there
 * is no daemon to restart.
 */
describe("app serve with no daemon running", () => {
  const plain = vector("the entry only");
  const inMode = (mode: ApiContext["mode"], apps: boolean) => { const p = profile(apps); return { ...p, ctx: { ...p.ctx, mode } as ApiContext }; };

  it("says apps/1 is not offered, and asks for no restart, on serve, served and unserve", async () => {
    for (const apps of [false, true]) {
      const { ctx, file } = inMode("one-shot", apps);
      const answer = await callApi(ctx, "app.serve", { bundle: file("plain", plain.bytes), grant: ["chat"] }) as { served: { ref: string } };
      expect(answer, `engine read apps: ${apps}`).toMatchObject({ offered: false });
      expect(answer).not.toHaveProperty("restart");
      const ref = answer.served.ref;
      expect(await callApi(ctx, "app.served")).toEqual({ apps: [expect.objectContaining({ ref })], offered: false });
      expect(await callApi(ctx, "app.unserve", { ref })).toEqual({ unserved: ref, apps: 0, offered: false });
      expect(await callApi(ctx, "app.served")).toEqual({ apps: [], offered: false });
    }
  });

  it("on a daemon, still says what its engine offers and when the list waits for a restart", async () => {
    const before = inMode("daemon", false);
    const first = await callApi(before.ctx, "app.serve", { bundle: before.file("plain", plain.bytes), grant: ["chat"] });
    expect(first).toMatchObject({ offered: false, restart: true });
    expect(await callApi(before.ctx, "app.served")).toMatchObject({ offered: false, restart: true });
    const after = inMode("daemon", true);
    const again = await callApi(after.ctx, "app.serve", { bundle: after.file("plain", plain.bytes), grant: ["chat"] });
    expect(again).toMatchObject({ offered: true });
    expect(again).not.toHaveProperty("restart");
    expect(await callApi(inMode("daemon", true).ctx, "app.served")).toEqual({ apps: [], offered: true, restart: true });
  });
});
