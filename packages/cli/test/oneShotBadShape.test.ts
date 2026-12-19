import { getEncodedToken } from "@cashu/cashu-ts";
import { fakeInvoice } from "@ghostly/browser/engine/paymentAdapters/providers/testing";
import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:fs";
import { open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pictureShape } from "../src/groupAdmin";
import { BIN, error, ghostly, home, localRelay, ok, testEnv, type LocalRelay } from "./support/cli";
// covers: headless.cli

/**
 * A one-shot whose argument has the wrong shape (no invoice, token, mint URL, identity provider, group link or local
 * service) is refused before the profile opens, in the words, code and exit it always had. It opened the profile online
 * and started every saved chat first: with 10 chats saved each typo cost 20 relay requests, the run's whole budget,
 * and 0.4 s more (1.4 s with 100 chats), for the refusal `invite join` gives a word that is no invite with none.
 */
describe("a one-shot with a malformed argument", { timeout: 120_000 }, () => {
  let relay: LocalRelay;
  const dir = home("one-shot-bad-shape");
  let env: NodeJS.ProcessEnv;

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    for (const label of ["bob", "carol", "dave"]) ok(await ghostly(["--home", dir, "invite", "create", "--label", label], { env }));
  });
  afterAll(() => relay?.close());

  it.each([
    [["pay", "notaninvoice"], "bad_request", 1, "Not a Lightning invoice, Lightning address or LNURL"],
    [["wallet", "redeem", "notatoken"], "bad_request", 1, "That is not a valid ecash token"],
    [["wallet", "add-mint", "notaurl"], "bad_request", 1, "That is not a valid mint URL"],
    [["wallet", "add-mint", "http://mint.example"], "bad_request", 1, "Mints must use https"],
    [["identity", "add", "bogus", "x"], "not_found", 3, "No identity provider bogus (ghostly identity providers)"],
    [["group", "join", "notalink"], "bad_request", 1, "This is not a link to a group"],
    [["service", "add", "s", "http://example.com:80"], "refused", 1, "Only services on this machine can be shared (localhost, 127.0.0.1 or [::1]): http://example.com/"],
  ])("%j is refused with no chat started", async (args, code, exit, message) => {
    relay.requests.length = 0;
    expect(error(await ghostly(["--home", dir, ...args], { env }), code, exit).message).toBe(message);
    expect(relay.requests).toEqual([]);
  });

  // A picture goes out to every contact, so a JPEG starts the chats; a file that is none is refused before any starts.
  it("a profile picture that is no JPEG is refused with no chat started", async () => {
    relay.requests.length = 0;
    const png = join(import.meta.dirname, "../../../e2e/support/avatar-fixtures/avatar.png");
    expect(error(await ghostly(["--home", dir, "profile", "picture", png], { env }), "bad_request", 1).message).toBe(`${png} is not a JPEG: convert it to a JPEG of at most 512×512 px and about 35 KB (128×128 is what the app sends)`);
    expect(relay.requests).toEqual([]);
  });

  // A pipe (`<(curl …)`, here a named one) can be read only once: the check before start leaves it to the handler,
  // which found it empty before. Each 50 ms an open and close of its write end ends a read left waiting for a writer.
  it.skipIf(process.platform === "win32")("a profile picture read from a pipe is still set", async () => {
    const jpeg = await readFile(join(import.meta.dirname, "../../../e2e/support/avatar-fixtures/avatar.jpg"));
    const pipe = join(dir, "picture.pipe");
    execFileSync("mkfifo", [pipe]);
    const run = ghostly(["--home", dir, "profile", "picture", pipe], { env });
    await writeFile(pipe, jpeg);
    let done = false;
    void run.finally(() => (done = true));
    while (!done) {
      await open(pipe, constants.O_WRONLY | constants.O_NONBLOCK).then((end) => end.close(), () => undefined);
      await new Promise((wait) => setTimeout(wait, 50));
    }
    ok(await run);
  });

  // `/dev/stdin < me.jpg`: a regular file to `stat`, but macOS opens `/dev/fd/0` again where the first read ended.
  it.skipIf(process.platform === "win32")("a profile picture read from stdin redirected from a file is still set", async () => {
    const stdin = await open(join(import.meta.dirname, "../../../e2e/support/avatar-fixtures/avatar.jpg"));
    try {
      const child = spawn(process.execPath, [BIN, "--home", dir, "profile", "picture", "/dev/stdin"], { env: testEnv(env), stdio: [stdin.fd, "pipe", "pipe"] });
      let stderr = "";
      child.stderr!.on("data", (d) => (stderr += d));
      const code = await new Promise<number | null>((done) => child.on("close", done));
      expect(code, stderr).toBe(0);
    } finally {
      await stdin.close();
    }
  });

  // Linux reopens `/dev/fd/N` at its start, so the run above passes there either way: the check itself reads no such path.
  it.skipIf(process.platform === "win32")("the check before start leaves a path under /dev to the handler", async () => {
    const png = await open(join(import.meta.dirname, "../../../e2e/support/avatar-fixtures/avatar.png"));
    try {
      await expect(pictureShape({ path: `/dev/fd/${png.fd}` })).resolves.toBeUndefined();
    } finally {
      await png.close();
    }
  });
});

/**
 * A one-shot of the wallet that names no chat (an invoice asked for, test coins, ecash taken, a mint added, a payment)
 * leaves every saved chat unstarted: it tells no chat anything. Each started them all first, the same refusal too:
 * with 10 chats saved, 32 relay requests and 0.2-0.3 s more. Every mint here is on loopback, where nothing listens.
 */
describe("a one-shot of the wallet that names no chat", { timeout: 120_000 }, () => {
  let relay: LocalRelay;
  const dir = home("one-shot-wallet-no-chat");
  let env: NodeJS.ProcessEnv;
  const nowhere = "http://127.0.0.1:9";
  // A token of one proof (its mint not one of this wallet's): refused before the mint is asked.
  const token = getEncodedToken({ mint: nowhere, unit: "sat", proofs: [{ id: "009a1f293253e41e", amount: 1, secret: "probe", C: "0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798" }] } as unknown as Parameters<typeof getEncodedToken>[0]);

  beforeAll(async () => {
    relay = await localRelay();
    env = { GHOSTLY_PKARR_RELAYS: relay.url };
    for (const label of ["bob", "carol", "dave"]) ok(await ghostly(["--home", dir, "invite", "create", "--label", label], { env }));
  });
  afterAll(() => relay?.close());

  it.each([
    ["wallet receive", ["wallet", "receive", "100"], "refused", 1, "You have no Testnet Cashu wallet: ghostly wallet create cashu"],
    ["wallet faucet", ["wallet", "faucet", "cashu"], "refused", 1, "You have no Testnet Cashu wallet: ghostly wallet create cashu"],
    ["pay", ["pay", fakeInvoice(10, new Uint8Array(32).fill(3))], "engine", 1, "Add a mint in Settings first"],
    ["wallet redeem", ["wallet", "redeem", token], "engine", 1, "Ecash from 127.0.0.1 is not accepted: its mint is not one of yours, and it is on this machine or a local network (add a mint there only if you run it yourself)"],
    ["wallet add-mint", ["wallet", "add-mint", nowhere], "unavailable", 1, "Could not reach 127.0.0.1:9. Check the address: it should be a Cashu mint."],
  ])("%s starts no chat", async (_, args, code, exit, message) => {
    relay.requests.length = 0;
    expect(error(await ghostly(["--home", dir, ...args], { env }), code, exit).message).toBe(message);
    expect(relay.requests).toEqual([]);
  });
});
