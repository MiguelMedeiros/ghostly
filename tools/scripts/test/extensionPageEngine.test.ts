import { join } from "node:path";
import { build, type Rollup } from "vite";
import { expect, it } from "vitest";
// covers: extension.engine

const ROOT = join(import.meta.dirname, "../../..");

/**
 * The extension runs the engine in its offscreen document; its app page is the UI. A module both reach goes into a chunk
 * they share, which the page loads at start: one constant of `packages/core/src/ghostlink.ts` read by the UI's delivery
 * marks brought the whole paired-chat protocol (ghostlink and its imports, the outbox, DHT delivery: about 130 KB
 * gzip) into the page. What the UI compares against lives in leaf modules (core's sendRefusals.ts, the engine's
 * notSent.ts) instead.
 */
it("the extension's app page loads none of the engine's protocol modules", async () => {
  const output = await build({
    configFile: join(ROOT, "apps/extension/vite.config.ts"),
    root: join(ROOT, "apps/extension"),
    logLevel: "silent",
    build: { write: false, minify: false },
  }) as Rollup.RollupOutput | Rollup.RollupOutput[];
  const files = (Array.isArray(output) ? output : [output]).flatMap((o) => o.output);
  const chunks = new Map(files.filter((f): f is Rollup.OutputChunk => f.type === "chunk").map((c) => [c.fileName, c]));
  const page = new Set(["app.js"]);
  for (const name of page) for (const next of chunks.get(name)?.imports ?? []) page.add(next);
  expect(chunks.has("app.js")).toBe(true);
  const loaded = [...page].flatMap((name) =>
    Object.entries(chunks.get(name)?.modules ?? {}).filter(([, m]) => m.renderedLength > 0).map(([id]) => id.slice(ROOT.length + 1)));
  // The probe is right: the page does load the UI and the core helpers it uses.
  expect(loaded).toContain("apps/ui/src/lib/delivery.ts");
  expect(loaded).toContain("packages/core/src/bytes.ts");
  const engineOnly = ["packages/core/src/ghostlink.ts", "packages/core/src/dhtDelivery.ts", "packages/core/src/ratchet.ts", "packages/browser/src/engine/outbox.ts"];
  expect(loaded.filter((id) => engineOnly.includes(id))).toEqual([]);
}, 120_000);
