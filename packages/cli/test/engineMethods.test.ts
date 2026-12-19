import { readFileSync, readdirSync } from "node:fs";
import { expect, it } from "vitest";
import { ENGINE_METHODS, ENGINE_PARAMS, SECRET_RESULTS, engineParamsProblem, hideSecretFields } from "../src/engineMethods";
import { error, ghostly, home, ok } from "./support/cli";
// covers: headless.engine-passthrough

const source = readFileSync(new URL("../../browser/src/shared/rpc.ts", import.meta.url), "utf8");

it("passes through exactly the app's EngineApi, and marks only its calls as secret", () => {
  const body = source.slice(source.indexOf("export interface EngineApi {"));
  const api = [...body.slice(0, body.indexOf("\n}\n")).matchAll(/^ {2}([a-zA-Z0-9]+)\(/gm)].map((m) => m[1]);
  expect([...ENGINE_METHODS].sort()).toEqual(api.sort());
  for (const method of SECRET_RESULTS) expect(api).toContain(method);
});

it("prints a new invoice without its mint quote id, which could mint the ecash it pays for, unless --show-secret", () => {
  const invoice = { quote: "mint-quote-id", invoice: "lntbs1...", expiresAt: 1, source: "cashu" };
  expect(hideSecretFields("walletReceiveLightning", invoice)).toEqual({ ...invoice, quote: "<hidden>" });
  expect(hideSecretFields("walletReceiveLightning", invoice, true)).toEqual(invoice);
  // A payment's quote is the mint's offer to pay out the user's own ecash: nothing to take.
  const melt = { quote: "melt-quote-id", amount: 1, feeReserve: 0, mint: "m" };
  expect(hideSecretFields("walletQuoteInvoice", melt)).toEqual(melt);
});

it("prints a group call's pass without its token or TURN passwords, which let anyone into the call as this member, unless --show-secret", () => {
  const pass = {
    url: "wss://sfu.example", token: "eyJ.pass", room: "r", identity: "k", expiresIn: 600,
    iceServers: [{ urls: "turn:turn.example:3478", username: "u", credential: "turn-password" }, { urls: "stun:stun.example" }],
  };
  expect(hideSecretFields("groupCallToken", pass)).toEqual({
    ...pass, token: "<hidden>",
    iceServers: [{ urls: "turn:turn.example:3478", username: "u", credential: "<hidden>" }, { urls: "stun:stun.example" }],
  });
  expect(hideSecretFields("groupCallToken", pass, true)).toEqual(pass);
  const { iceServers: _, ...bare } = pass;
  expect(hideSecretFields("groupCallToken", bare)).toEqual({ ...bare, token: "<hidden>" });
});

it("prints companionStatus and pairCompanion without deviceSetSecret or pairingCode unless --show-secret", () => {
  const status = {
    enabled: true, running: true, role: "client", deviceId: "z", deviceKey: "k",
    deviceSetSecret: "secret-b64", pairingCode: "ghostly-companion:v1:secret-b64:k:client",
    cliEnrollCommand: "ghostly companion on --device \"client:k:App\"",
  };
  expect(hideSecretFields("companionStatus", status)).toEqual({ ...status, deviceSetSecret: "<hidden>", pairingCode: "<hidden>" });
  expect(hideSecretFields("companionStatus", status, true)).toEqual(status);
  expect(hideSecretFields("pairCompanion", status)).toEqual({ ...status, deviceSetSecret: "<hidden>", pairingCode: "<hidden>" });
  expect(hideSecretFields("pairCompanion", status, true)).toEqual(status);
});

it("says what each call takes as rpc.ts types it", () => {
  expect(ENGINE_PARAMS).toEqual(engineShapes(source));
  expect(ENGINE_PARAMS.renameLink).toBe("{ linkId, label }");
  expect(ENGINE_PARAMS.usdtLock).toBe("{ network? }?");
  expect(ENGINE_PARAMS.createLink).toBe("");
});

it("finds a call given less than it takes", () => {
  expect(engineParamsProblem("renameLink", undefined)).toBe("no parameters given");
  expect(engineParamsProblem("renameLink", {})).toBe("linkId, label missing");
  expect(engineParamsProblem("renameLink", { linkId: "c" })).toBe("label missing");
  expect(engineParamsProblem("renameLink", { linkId: "c", label: "x" })).toBeUndefined();
  expect(engineParamsProblem("updateSettings", { nick: "x" })).toBe("settings missing");
  // null is a value: no chat on screen.
  expect(engineParamsProblem("setActiveLink", { linkId: null })).toBeUndefined();
  expect(engineParamsProblem("usdtLock", undefined)).toBeUndefined();
  expect(engineParamsProblem("createLink", undefined)).toBeUndefined();
  expect(engineParamsProblem("getMessages", {})).toBe("linkId missing");
  // A type's name is not looked into.
  expect(engineParamsProblem("walletCreate", {})).toBeUndefined();
  expect(engineParamsProblem("walletCreate", undefined)).toBe("no parameters given");
});

it("finds a word for a call's true or false, or what is not a contact's key", () => {
  const key = "o".repeat(52);
  expect(engineParamsProblem("setContactBlocked", { peerPubKeyZ32: key, blocked: true })).toBeUndefined();
  expect(engineParamsProblem("setContactBlocked", { peerPubKeyZ32: key, blocked: "false" })).toBe("blocked must be true or false");
  expect(engineParamsProblem("setContactBlocked", { peerPubKeyZ32: key, blocked: null })).toBe("blocked must be true or false");
  expect(engineParamsProblem("setContactBlocked", { peerPubKeyZ32: key })).toBe("blocked missing");
  for (const peerPubKeyZ32 of ["__proto__", "o".repeat(51), `${"o".repeat(51)}b`, 5]) {
    expect(engineParamsProblem("setContactBlocked", { peerPubKeyZ32, blocked: false })).toBe("peerPubKeyZ32 must be a contact's key");
  }
});

it("`engine --list --verbose` names what each call takes", { timeout: 60_000 }, async () => {
  const dir = home("engine-list");
  const listed = ok(await ghostly(["--home", dir, "engine", "--list", "--verbose"])) as { methods: string[]; takes: Record<string, string> };
  expect(listed.methods).toContain("renameLink");
  expect(listed.takes).toMatchObject({ renameLink: "{ linkId, label }", updateSettings: "{ settings }", getMessages: "{ linkId }", getState: "" });
  expect(Object.keys(listed.takes).sort()).toEqual(listed.methods);
  expect(ok(await ghostly(["--home", dir, "engine", "--list"]))).toEqual({ methods: listed.methods });
});

it("says what a call takes before the profile opens and before --yes is asked (usage, exit 2)", { timeout: 120_000 }, async () => {
  const dir = home("engine-takes-first");
  // Before: `engine switchGroup` asked for --yes (confirm, exit 5) and, given it, said its parameters were missing
  // (bad_request, exit 1), the profile opened for both. A call that cannot run never asks to confirm a deletion.
  const cases: [args: string[], message: string][] = [
    [["switchGroup"], "switchGroup takes { groupId, to }: no parameters given (ghostly engine --list --verbose)"],
    [["switchGroup", "--yes"], "switchGroup takes { groupId, to }: no parameters given (ghostly engine --list --verbose)"],
    [["switchGroup", JSON.stringify({ groupId: "g" })], "switchGroup takes { groupId, to }: to missing (ghostly engine --list --verbose)"],
    [["removeLink"], "removeLink takes { linkId }: no parameters given (ghostly engine --list --verbose)"],
    [["removeLink", "{}", "--yes"], "removeLink takes { linkId }: linkId missing (ghostly engine --list --verbose)"],
    [["removeLink", "[\"c\"]"], "The parameters must be JSON (an object), not a list"],
    [["renameLink", JSON.stringify({ linkId: "c" })], "renameLink takes { linkId, label }: label missing (ghostly engine --list --verbose)"],
  ];
  for (const [args, message] of cases) {
    const result = await ghostly(["--home", dir, "engine", ...args]);
    expect(error(result, "usage", 2).message, args.join(" ")).toBe(message);
  }
  expect((await ghostly(["--home", dir, "engine", "removeLink"])).json.error).toMatchObject({ details: { takes: "{ linkId }" } });
  // No profile was made or opened for them.
  expect(readdirSync(dir)).toEqual([]);
  // A call that can run still asks for --yes first.
  for (const args of [["switchGroup", JSON.stringify({ groupId: "g", to: "c" })], ["removeLink", JSON.stringify({ linkId: "c" })]]) {
    expect(error(await ghostly(["--home", dir, "engine", ...args]), "confirm", 5).message, args[0]).toContain("--yes");
  }
});

/** Each EngineApi call's parameter, in ENGINE_PARAMS' words. */
function engineShapes(text: string): Record<string, string> {
  const start = text.indexOf("export interface EngineApi {");
  const body = text.slice(start, text.indexOf("\n}\n", start));
  const shapes: Record<string, string> = {};
  for (const m of body.matchAll(/^ {2}([a-zA-Z0-9]+)\(/gm)) {
    let i = m.index + m[0].length;
    const from = i;
    for (let depth = 1; depth; i++) depth += "({[<".includes(body[i]) ? 1 : ")}]>".includes(body[i]) ? -1 : 0;
    shapes[m[1]] = shapeOf(body.slice(from, i - 1).trim());
  }
  return shapes;
}

function shapeOf(param: string): string {
  if (!param) return "";
  const [, optional, type] = /^params(\??)\s*:\s*([\s\S]*)$/.exec(param) ?? [];
  if (type === undefined) throw new Error(`Not a params: ${param}`);
  const trimmed = type.trim();
  return (oneObject(trimmed) ? `{ ${keysOf(trimmed.slice(1, -1)).join(", ")} }` : trimmed.replace(/import\("[^"]+"\)\./g, "").replace(/\s+/g, " ")) + optional;
}

/** Whether the type is one object literal (not `{…} | {…}`, nor `{…} & T`). */
function oneObject(type: string): boolean {
  if (type[0] !== "{") return false;
  let depth = 0;
  for (let i = 0; i < type.length; i++) {
    if ("({[<".includes(type[i])) depth++;
    else if (")}]>".includes(type[i]) && !--depth) return i === type.length - 1;
  }
  return false;
}

function keysOf(inner: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let next = true;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if ("({[<".includes(c)) depth++;
    else if (")}]>".includes(c)) depth--;
    else if (!depth && (c === ";" || c === ",")) next = true;
    else if (!depth && next && /\S/.test(c)) {
      const key = /^([a-zA-Z0-9]+)(\??)\s*:/.exec(inner.slice(i));
      if (!key) throw new Error(`Not a key: ${inner.slice(i, i + 40)}`);
      keys.push(key[1] + key[2]);
      i += key[0].length - 1;
      next = false;
    }
  }
  return keys;
}
