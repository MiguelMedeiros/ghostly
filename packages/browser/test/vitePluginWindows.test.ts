import { afterEach, describe, expect, it, vi } from "vitest";

// guards: #1864

/**
 * The Desktop app for Windows is built on Windows (release.yml), where `node:path` writes `\` and Vite hands every
 * resolved id with `/` (its `normalizePath`). `ghostlyPlatformModules()` normalizes Windows paths for SDK and crypto
 * package deduping, while `apps/ui/src/` modules are never swapped in Vite (wired explicitly via `registerPlatformHost`).
 */
vi.mock("node:path", async () => {
  const path = await vi.importActual<typeof import("node:path")>("node:path");
  return { ...path.win32, default: path.win32 };
});
vi.mock("node:url", async () => {
  const url = await vi.importActual<typeof import("node:url")>("node:url");
  return { ...url, fileURLToPath: () => "C:\\repo\\packages\\browser\\" };
});

type ResolveId = (
  this: { resolve: (source: string, importer?: string, options?: object) => Promise<{ id: string } | null> },
  source: string,
  importer: string | undefined,
  options: object,
) => Promise<string | { id: string } | null>;

describe("ghostlyPlatformModules on Windows", () => {
  afterEach(() => {
    delete process.env.GHOSTLY_PLUGINS;
  });

  it("normalizes SDK and browser package replacements with forward slashes", async () => {
    const { ghostlyPlatformModules } = await import("../vite-plugin");
    const resolveId = ghostlyPlatformModules().resolveId as unknown as ResolveId;
    const vite = { resolve: async () => null };
    expect(await resolveId.call(vite, "@ghostlytools/sdk", "C:\\repo\\apps\\ui\\src\\main.tsx", {})).toBe(
      "C:/repo/packages/sdk/src/index.ts",
    );
    expect(await resolveId.call(vite, "noise-curve-ed", "C:\\repo\\packages\\browser\\src\\engine\\node.ts", {})).toBe(
      "C:/repo/packages/browser/src/platform/noiseCurveEd.ts",
    );
  });

  it("deduplicates bitcoinerlab secp256k1 and nostr-tools noble imports on Windows paths", async () => {
    const { ghostlyPlatformModules } = await import("../vite-plugin");
    const resolveId = ghostlyPlatformModules().resolveId as unknown as ResolveId;
    const resolvedFrom: string[] = [];
    const vite = {
      resolve: async (_source: string, importer?: string) => {
        resolvedFrom.push(importer ?? "");
        return { id: "C:/repo/node_modules/@noble/hashes/sha2.js" };
      },
    };
    expect(
      await resolveId.call(
        vite,
        "@noble/curves/secp256k1",
        "C:\\repo\\node_modules\\@bitcoinerlab\\descriptors-scure\\dist\\index.js",
        {},
      ),
    ).toBe("C:/repo/packages/browser/src/platform/nobleSecp256k1.ts");
    await resolveId.call(
      vite,
      "@noble/hashes/sha2",
      "C:\\repo\\node_modules\\nostr-tools\\lib\\esm\\nip04.js",
      {},
    );
    expect(resolvedFrom).toEqual(["C:/repo/package.json"]);
  });

  it("never swaps apps/ui/src modules (platform DI is explicit through registerPlatformHost)", async () => {
    const { ghostlyPlatformModules } = await import("../vite-plugin");
    const resolveId = ghostlyPlatformModules().resolveId as unknown as ResolveId;
    for (const uiFile of [
      "apps/ui/src/hooks/useChat.ts",
      "apps/ui/src/hooks/useBackgroundPoller.ts",
      "apps/ui/src/lib/pkarr.ts",
      "apps/ui/src/lib/crypto.ts",
      "apps/ui/src/lib/platform.ts",
      "apps/ui/src/lib/updates.ts",
    ]) {
      const vite = { resolve: async () => ({ id: `C:/repo/${uiFile}` }) };
      expect(await resolveId.call(vite, "./module", "C:/repo/apps/ui/src/pages/Chat.tsx", {}), uiFile).toBeNull();
    }
  });
});
