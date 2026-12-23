import { existsSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createIdentity } from "@ghostly/core";
import type { StoredLink } from "@ghostly/browser/shared/types";
import { callApi, type ApiContext } from "../src/api";
import { CliError } from "../src/errors";
import { profilePaths } from "../src/profiles";
import { openPersistentIndexedDb } from "../src/runtime/storage";
import { error, ghostly, home, ok } from "./support/cli";
// covers: headless.cli

/**
 * `settings set <key> <value>` reads the value as JSON, and the word itself when it is not JSON. A nick is text: a word
 * that also reads as JSON (2024, true, null) was a number or a boolean and refused, while `nick Bob` went through.
 */
describe("settings set", () => {
  it("takes a nick as the word given, also one that reads as JSON", { timeout: 60_000 }, async () => {
    const dir = home("settings-nick");
    const nick = async (value: string) => ok(await ghostly(["--home", dir, "settings", "set", "nick", value])).nick;
    expect(await nick("Bob")).toBe("Bob");
    for (const word of ["2024", "true", "false", "null", "007"]) expect(await nick(word)).toBe(word);
    // Quoted as JSON, it is the text inside the quotes, as before.
    expect(await nick('"2024"')).toBe("2024");
  });

  it("refuses a name every object has (constructor, toString), and stores nothing under it", { timeout: 60_000 }, async () => {
    // `settings set constructor 5` answered with the settings, `"constructor":5` among them, and kept it for good.
    const dir = home("settings-own-names");
    const names = ["constructor", "toString", "hasOwnProperty"];
    for (const name of names) {
      expect(error(await ghostly(["--home", dir, "settings", "set", name, "5"]), "usage", 2).message).toContain(`${name} is not a setting the CLI changes`);
    }
    const shown = ok(await ghostly(["--home", dir, "settings", "get"]));
    for (const name of names) expect(Object.hasOwn(shown, name), name).toBe(false);
  });

  it("refuses an unknown key or a value of the wrong kind as a usage error, before the profile opens", { timeout: 60_000 }, async () => {
    // Both opened the profile, asked the Pkarr relays, then answered bad_request (exit 1) with no "did you mean".
    const dir = home("settings-usage");
    const keys = "relays, irohRelays, hyperdhtRelay, iceServers, publicProfiles, online, shareProfile, sendTyping, nick, autoDownloads, serveFiles, daemonPresence, escrowAutoApproveSats, escrowOwnerChat, escrowMainnetBeta";
    const usage = (args: string[]) => ghostly(["--home", dir, "settings", "set", ...args]);
    expect(error(await usage(["sendtyping", "false"]), "usage", 2).message).toBe(`sendtyping is not a setting the CLI changes (did you mean sendTyping?): ghostly settings set takes ${keys} (ghostly help settings set)`);
    expect(error(await usage(["SENDTYPING", "false"]), "usage", 2).message).toContain("(did you mean sendTyping?)");
    expect(error(await usage(["nothing", "false"]), "usage", 2).message).toBe(`nothing is not a setting the CLI changes: ghostly settings set takes ${keys} (ghostly help settings set)`);
    // Before stdin is read: the key alone is wrong.
    expect(error(await ghostly(["--home", dir, "settings", "set", "sendtyping", "-"], { input: "false\n" }), "usage", 2).message).toContain("did you mean sendTyping?");
    const settings = "ghostly settings set <key> <json-value> [--force] [--confirm] [--confirm-real]";
    expect(error(await usage(["online", "maybe"]), "usage", 2).message).toBe(`online takes true or false, not "maybe": ${settings}`);
    expect(error(await usage(["online", "1"]), "usage", 2).message).toBe(`online takes true or false, not "1": ${settings}`);
    expect(error(await usage(["relays", "wss://relay.example"]), "usage", 2).message).toBe(`relays takes a JSON list of strings, like '["https://relay.example.org"]': ${settings}`);
    const ice = `iceServers takes a JSON list of ICE servers, each an object, like '[{"urls":"stun:stun.example.org:3478"}]' (a TURN one also has "username" and "credential"): ${settings}`;
    expect(error(await usage(["iceServers", "[1]"]), "usage", 2).message).toBe(ice);
    // A list of addresses, as relays takes, or one server alone: the refusal shows the shape. Before, both read "takes a
    // JSON list of ICE servers" to a person who had just given a list of them.
    expect(error(await usage(["iceServers", '["stun:127.0.0.1:3478"]']), "usage", 2).message).toBe(ice);
    expect(error(await usage(["iceServers", '{"urls":"stun:127.0.0.1:3478"}']), "usage", 2).message).toBe(ice);
    // Nothing was made of the home: the profile never opened.
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
  });

  it("names escrowAutoApproveSats' range when a value is past the engine's cap", { timeout: 60_000 }, async () => {
    // 9007199254740991 passed the CLI's "from 0 up" and the engine refused it as `engine` (exit 1): "is a non-negative
    // integer number of test sats", which it is, without naming the cap of 2,100,000,000,000,000 (21M BTC in sats).
    const dir = home("settings-escrow-cap");
    const settings = "ghostly settings set <key> <json-value> [--force] [--confirm] [--confirm-real]";
    for (const value of ["9007199254740991", "2100000000000001"]) {
      expect(error(await ghostly(["--home", dir, "settings", "set", "escrowAutoApproveSats", value]), "usage", 2).message).toBe(`escrowAutoApproveSats takes a whole number from 0 to 2100000000000000, not "${value}": ${settings}`);
    }
    // A socket's caller (`settings.set`) is told the same range, as bad_request.
    const api = callApi({} as ApiContext, "settings.set", { escrowAutoApproveSats: 9_007_199_254_740_991 });
    await expect(api).rejects.toBeInstanceOf(CliError);
    await expect(api).rejects.toMatchObject({ code: "bad_request", message: "escrowAutoApproveSats must be a whole number from 0 to 2100000000000000" });
    // The cap itself is taken (a raise from 0: the owner's --confirm).
    expect(ok(await ghostly(["--home", dir, "settings", "set", "escrowAutoApproveSats", "2100000000000000", "--confirm"])).escrowAutoApproveSats).toBe(2_100_000_000_000_000);
  });

  it("refuses an escrowOwnerChat that names no 1:1 contact here, and keeps the one set before", { timeout: 60_000 }, async () => {
    // A typo or a short id prefix was taken with exit 0, and every escrow fund, release, refund, sweep and arbitrate
    // was refused after that: "ownerChat must resolve to an existing non-group 1:1 contact".
    const dir = home("settings-escrow-owner-chat");
    ok(await ghostly(["--home", dir, "status"]));
    const store = await openPersistentIndexedDb(profilePaths(dir, "default").db);
    const { db } = await import("@ghostly/browser/engine/db");
    const owner = createIdentity().pubKeyZ32;
    await db.putLink({ id: "chat-owner", profile: "paired-chat/1", createdAt: 1, label: "Owner", seedB64: createIdentity().seedB64,
      encKeyB64: createIdentity().seedB64, peerPubKeyZ32: owner, participationSeed: createIdentity().seedB64,
      pairedPeerKey: owner, peerTrust: { version: 1 } } as StoredLink);
    await store.close();
    const set = (value: string) => ghostly(["--home", dir, "settings", "set", "escrowOwnerChat", value]);
    expect(ok(await set("Owner")).escrowOwnerChat).toBe("Owner");
    for (const bad of ["Ownr", "chat-ow", "nobody"]) {
      const { message } = error(await set(bad), "bad_request", 1);
      expect(message).toBe(`escrowOwnerChat "${bad}" names no 1:1 contact here: ownerChat must resolve to an existing non-group 1:1 contact. Give the chat's id, the contact's key or the name you gave the contact (ghostly chat list)`);
    }
    expect(ok(await ghostly(["--home", dir, "settings", "get"])).escrowOwnerChat).toBe("Owner");
    // The chat's id and the contact's key are taken too, and "" still clears it (changing or clearing it: --confirm).
    const change = (value: string) => ghostly(["--home", dir, "settings", "set", "escrowOwnerChat", value, "--confirm"]);
    expect(ok(await change("chat-owner")).escrowOwnerChat).toBe("chat-owner");
    expect(ok(await change(owner)).escrowOwnerChat).toBe(owner);
    expect(ok(await change('""')).escrowOwnerChat).toBe("");
  });

  it("says a TURN server the CLI does not use on stderr: stdout holds the settings alone", { timeout: 60_000 }, async () => {
    // The warning was a `warning` key of the settings JSON, with nothing on stderr.
    const dir = home("settings-ice-warning");
    const servers = [{ urls: "turns:turn.example:5349", username: "u", credential: "c" }];
    const result = await ghostly(["--home", dir, "settings", "set", "iceServers", JSON.stringify(servers)]);
    const set = ok(result);
    expect(Object.hasOwn(set, "warning")).toBe(false);
    expect(result.stderr).toContain("ghostly: The CLI reaches TURN over UDP only: it does not use turns:turn.example:5349");
    expect(set).toEqual(ok(await ghostly(["--home", dir, "settings", "get"])));
    // The address is named without its user and password, which bots would log from stderr.
    const login = [{ urls: "turns:user:s3cr3t@turn.example:5349", username: "u", credential: "c" }];
    const said = await ghostly(["--home", dir, "settings", "set", "iceServers", "-"], { input: JSON.stringify(login) });
    ok(said);
    expect(said.stderr).toContain("it does not use turns:turn.example:5349");
    expect(said.stderr).not.toContain("s3cr3t");
  });

  it("refuses a HyperDHT relay with a login or a token, which every contact would be told, and keeps none", { timeout: 60_000 }, async () => {
    const dir = home("settings-hyperdht-relay");
    for (const [bad, words] of [["wss://alice:hunter2@relay.example", "leave the user and password out of the address"], ["wss://relay.example/?token=s3cr3t", "not a relay address"], ["wss://relay.example/#s3cr3t", "not a relay address"]]) {
      // The refusal names the relay without its login, password, query or fragment.
      const { message } = error(await ghostly(["--home", dir, "settings", "set", "hyperdhtRelay", bad]), "bad_request", 1);
      expect(message).toMatch(new RegExp(`^hyperdhtRelay: ${words}: wss://relay\\.example/?$`));
      expect(message).not.toMatch(/alice|hunter2|s3cr3t/);
    }
    // None kept: the default (none) is what `settings get` shows.
    expect(ok(await ghostly(["--home", dir, "settings", "get"])).hyperdhtRelay).toBe("");
    expect(ok(await ghostly(["--home", dir, "settings", "set", "hyperdhtRelay", "wss://relay.example"])).hyperdhtRelay).toBe("wss://relay.example");
  });

  it("refuses two Iroh or HyperDHT relays pasted as one address, or a host no DNS name has, and keeps none", { timeout: 60_000 }, async () => {
    // `new URL` keeps a comma and `!$&'()*+;=` in a host: it was taken with exit 0, as one relay that never resolves.
    const dir = home("settings-relay-host");
    for (const bad of ["https://a.example,https://b.example", "https://relay,example.org", "https://relay*x.example.org"]) {
      expect(error(await ghostly(["--home", dir, "settings", "set", "irohRelays", JSON.stringify([bad])]), "bad_request", 1).message).toBe(`irohRelays: not a relay address: ${bad}`);
    }
    for (const bad of ["wss://a.example,wss://b.example", "wss://relay!x.example.org"]) {
      expect(error(await ghostly(["--home", dir, "settings", "set", "hyperdhtRelay", bad]), "bad_request", 1).message).toBe(`hyperdhtRelay: not a relay address: ${bad}`);
    }
    const kept = ok(await ghostly(["--home", dir, "settings", "get"]));
    expect(kept.hyperdhtRelay).toBe("");
    expect(kept.irohRelays).not.toContain("https://a.example,https://b.example");
    // Each on its own, they are taken.
    const both = ["https://a.example/", "https://b.example/"];
    expect(ok(await ghostly(["--home", dir, "settings", "set", "irohRelays", JSON.stringify(both)])).irohRelays).toEqual(both);
  });

  it("`engine updateSettings` refuses a relay or TURN address without saying its login, token or a key in it", { timeout: 60_000 }, async () => {
    // The engine's refusal comes back as it is: it quoted the address whole, the user and password with it.
    const dir = home("engine-relay-refusal");
    const hex = "5ec7e75ec7e7".repeat(6).slice(0, 64);
    const refusals: [Record<string, unknown>, string][] = [
      [{ irohRelays: ["https://alice:hunter2@iroh.example/?token=s3cr3t"] }, "Not a relay address: https://iroh.example/"],
      [{ irohRelays: ["wss://alice:hunter2@iroh.example/"] }, "Use an https:// relay address: wss://iroh.example/"],
      [{ irohRelays: [`wss://${hex}`] }, "Use an https:// relay address: wss://…"],
      [{ hyperdhtRelay: "wss://alice:hunter2@relay.example/#s3cr3t" }, "Not a relay address: wss://relay.example/"],
      [{ pushRelay: "ftp://push.example/?token=s3cr3t" }, "Use an https:// relay address: ftp://push.example/"],
      [{ pushRelay: "https://push,lan/?token=s3cr3t" }, "Not a relay address: https://push,lan/"],
      [{ nostr: { relays: [`wss://alice:${"hunter2".repeat(6)}@relay example`] } }, "Not a relay address: wss://relay example"],
      [{ nostr: { relays: [`nsec1${"hunter2".repeat(8)}`] } }, "Not a relay address: (hidden)"],
      [{ iceServers: [{ urls: "turn:alice:hunter2@turn.example/x" }] }, "“turn:turn.example/x” is not a TURN or STUN address (turn:host:port)"],
    ];
    for (const [settings, said] of refusals) {
      const result = await ghostly(["--home", dir, "engine", "updateSettings", JSON.stringify({ settings })]);
      expect(error(result, "engine", 1).message, JSON.stringify(settings)).toBe(said);
      expect(result.stdout + result.stderr).not.toMatch(/alice|hunter2|s3cr3t|5ec7e7/);
    }
  });

  it("says on stderr that the CLI's own HyperDHT does not dial through the HyperDHT relay it keeps", { timeout: 60_000 }, async () => {
    // It answered ok and showed the relay as in effect, while the CLI kept dialling HyperDHT from its own address.
    const dir = home("settings-hyperdht-relay-unused");
    const result = await ghostly(["--home", dir, "settings", "set", "hyperdhtRelay", "wss://relay.example"]);
    const set = ok(result);
    expect(set.hyperdhtRelay).toBe("wss://relay.example");
    expect(Object.hasOwn(set, "warning")).toBe(false);
    expect(result.stderr).toContain("ghostly: This CLI runs HyperDHT itself and does not dial through hyperdhtRelay");
    // Clearing it says nothing.
    expect((await ghostly(["--home", dir, "settings", "set", "hyperdhtRelay", '""'])).stderr).not.toContain("hyperdhtRelay");
  });

  it("says on stderr that GHOSTLY_PKARR_RELAYS or GHOSTLY_IROH_RELAYS pins the relays, and keeps the setting", { timeout: 60_000 }, async () => {
    // Taken with exit 0 and nothing said, while `status` went on naming the variable's relays (every test runs pinned).
    const dir = home("settings-relays-pinned");
    const relays = await ghostly(["--home", dir, "settings", "set", "relays", '["https://relay.example"]']);
    expect(ok(relays).relays).toEqual(["https://relay.example"]);
    expect(Object.hasOwn(relays.json, "warning")).toBe(false);
    expect(relays.stderr).toContain("ghostly: GHOSTLY_PKARR_RELAYS is set where this profile runs, and only its relays are used: relays is kept for when the profile runs without it");
    const iroh = await ghostly(["--home", dir, "settings", "set", "irohRelays", '["https://iroh.example/"]']);
    expect(ok(iroh).irohRelays).toEqual(["https://iroh.example/"]);
    expect(iroh.stderr).toContain("ghostly: GHOSTLY_IROH_RELAYS is set where this profile runs, and only its relays are used: irohRelays is kept for when the profile runs without it");
    // Another key says nothing of them.
    const other = await ghostly(["--home", dir, "settings", "set", "sendTyping", "false"]);
    expect(ok(other).sendTyping).toBe(false);
    expect(other.stderr).not.toContain("GHOSTLY_");
  });
});
