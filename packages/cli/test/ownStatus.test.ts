import { afterAll, describe, expect, it, vi } from "vitest";
import type { EngineState } from "@ghostly/browser/shared/types";
import type { PersonStatus } from "@ghostly/core";
import { callApi, type ApiContext } from "../src/api";
import { parseArgs } from "../src/args";
import { COMMANDS, idSlot, positionals, takesText } from "../src/commands";
import { CARD_TIME_FORMS } from "../src/commands/shared";
import { error, ghostly, home, ok, Running } from "./support/cli";
// covers: headless.cli

/** `status set|clear|show`: this profile's status (WISP 401 § Presence and status), beside plain `status`. */

const line = (...argv: string[]) => {
  const spec = COMMANDS["status set"], parsed = parseArgs(argv, spec.options ?? {}, idSlot(spec), { command: "status set", text: takesText(spec) });
  return spec.params!(parsed, positionals(spec, parsed.positionals));
};
const usage = (...argv: string[]) => {
  try { line(...argv); } catch (e) { expect(e).toMatchObject({ code: "usage" }); return (e as Error).message; }
  throw new Error(`taken: ${argv.join(" ")}`);
};

describe("status set's line", () => {
  it("takes a text, one emoji, an availability and an end, as the engine keeps them", () => {
    const before = Date.now();
    const params = line("At", "lunch", "--emoji", "🍕", "--availability", "busy", "--until", "30m");
    expect(params).toMatchObject({ text: "At lunch", emoji: "🍕", availability: "busy" });
    expect(params.until).toBeGreaterThanOrEqual(before + 30 * 60_000);
    expect(params.until).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
    // One line, as contacts see it; an availability alone, or an emoji alone, is a status too.
    expect(line("in\na  call ")).toEqual({ text: "in a call" });
    expect(line("--availability", "dnd")).toEqual({ availability: "dnd" });
    expect(line("--emoji", "❤")).toEqual({ emoji: "❤️" });
    expect(line("Away", "--force")).toEqual({ text: "Away", force: true });
    // A date, or milliseconds, as a card's time is written.
    const at = new Date(Date.now() + 10 * 86_400_000).toISOString(), ms = Date.now() + 60_000;
    expect(line("Off", "--until", at).until).toBe(Date.parse(at));
    expect(line("Off", "--until", String(ms)).until).toBe(ms);
  });

  it("refuses what the engine would cut or drop, before the profile opens, naming the option (exit 2)", () => {
    expect(usage("x".repeat(61))).toBe("<text> is up to 60 characters, not 61 characters");
    // Emoji count as one character each, invisible ones not at all.
    expect(line(`${"x".repeat(58)}👻👻`).text).toBe(`${"x".repeat(58)}👻👻`);
    expect(line(`${"x".repeat(60)}\u200b`).text).toBe("x".repeat(60));
    expect(line(`${" ".repeat(3839)}x`).text).toBe("x");
    expect(usage(`${" ".repeat(3840)}x`)).toBe("<text> is up to 60 characters, not 3841 characters as given");
    // A text that fits is kept whole however much invisible padding it has: it was cut to 240 raw units first (48 kept).
    const padded = Array.from({ length: 50 }, (_, i) => `${String.fromCharCode(97 + (i % 26))}\u200b\u200b\u200b\u200b`).join("");
    expect(line(padded).text).toBe(padded.replaceAll("\u200b", ""));
    expect(usage("see", "https://example.com")).toBe("<text> is plain text: no link or markup");
    expect(usage("\u200b")).toBe("<text> needs a character that shows");
    expect(usage("hi", "--emoji", "ab")).toBe('--emoji takes one emoji, not "ab"');
    expect(usage("hi", "--emoji", "🍕🍕")).toBe('--emoji takes one emoji, not "🍕🍕"');
    expect(usage("hi", "--availability", "lunch")).toMatch(/^--availability takes available, busy, away or dnd, not "lunch"/);
    expect(usage("hi", "--until", "2020-01-01")).toBe('--until takes a time to come, not "2020-01-01": a status that ended is none');
    expect(usage("hi", "--until", "0m")).toMatch(/^--until takes a time to come/);
    expect(usage("hi", "--until", "400d")).toBe('--until takes a time within a year from now, not "400d"');
    // A time it cannot read names every form it takes, as its help does: before, only milliseconds and dates.
    for (const until of ["soon", "2y", "30s", "1.5h", "-1h", "2027"]) {
      expect(usage("hi", "--until", until)).toBe(`--until takes 30m, 2h or 1d from now (whole minutes, hours or days), milliseconds or a date: ${CARD_TIME_FORMS}, not ${JSON.stringify(until)}`);
    }
    // A date with no year is not 2001's (a time past), nor milliseconds before 2000 1970's: the year is what it lacks.
    for (const until of ["Dec 25 10:00", "100000000000"]) {
      expect(usage("hi", "--until", until)).toBe(`--until takes 30m, 2h or 1d from now (whole minutes, hours or days), milliseconds or a date: ${CARD_TIME_FORMS}, the date with its year, not ${JSON.stringify(until)}`);
    }
    expect(usage()).toBe("Nothing to set: give a <text>, --emoji or --availability");
    expect(usage("--until", "1h")).toBe("Nothing to set: give a <text>, --emoji or --availability");
  });
});

function fake(initial?: PersonStatus, presence?: { presence?: "active" | "idle"; sharePresence?: boolean; online?: boolean }) {
  let own = initial;
  const settings = { online: presence?.online ?? true };
  const node = {
    getState: () => ({ links: [], groups: [], settings, transport: {} }) as unknown as EngineState,
    getSettings: () => settings,
    setOwnStatus: vi.fn(async ({ status }: { status: PersonStatus }) => { own = status; }),
    clearOwnStatus: vi.fn(async () => { own = undefined; }),
    getOwnStatus: vi.fn(() => ({ ...(own ? { status: own } : {}), ...(presence?.presence && { presence: presence.presence }), sharePresence: presence?.sharePresence ?? true })),
    setPresence: vi.fn(),
  };
  const ctx = { runtime: { server: { node }, paths: { name: "default" } }, hub: { onEvent: () => () => {}, onState: () => () => {}, lastSeq: 0, replay: () => [] }, mode: "daemon", version: "test" } as unknown as ApiContext;
  return { ctx, node };
}

describe("the socket's status.set|clear|get", () => {
  it("sets, shows and clears through the engine, answering every field, and never says presence", async () => {
    const { ctx, node } = fake();
    expect(await callApi(ctx, "status.get", {})).toEqual({ status: null, presence: null });
    const until = Date.now() + 60_000;
    const set = { status: { text: "At lunch", emoji: "🍕", availability: "busy", until } };
    expect(await callApi(ctx, "status.set", { text: "At lunch", emoji: "🍕", availability: "busy", until })).toEqual(set);
    expect(node.setOwnStatus).toHaveBeenLastCalledWith({ status: { text: "At lunch", emoji: "🍕", availability: "busy", until } });
    expect(await callApi(ctx, "status.get", {})).toEqual({ ...set, presence: null });
    // A new one replaces it whole: what it leaves out is null.
    expect(await callApi(ctx, "status.set", { text: "Back" })).toEqual({ status: { text: "Back", emoji: null, availability: null, until: null } });
    expect(await callApi(ctx, "status.clear", {})).toEqual({ status: null });
    expect(node.clearOwnStatus).toHaveBeenCalledOnce();
    expect(node.setPresence).not.toHaveBeenCalled();
  });

  it("status.get says the presence contacts see: the engine's own while it shares it, else null", async () => {
    expect(await callApi(fake(undefined, { presence: "active" }).ctx, "status.get", {})).toEqual({ status: null, presence: "active" });
    expect(await callApi(fake(undefined, { presence: "idle" }).ctx, "status.get", {})).toEqual({ status: null, presence: "idle" });
    // A profile restored with "Share when I'm online" off says none, even from a daemon with daemonPresence on.
    expect(await callApi(fake(undefined, { presence: "active", sharePresence: false }).ctx, "status.get", {})).toEqual({ status: null, presence: null });
    // Nor one offline (settings set online false): it has no session, and the engine's own `active` reached nobody.
    expect(await callApi(fake(undefined, { presence: "active", online: false }).ctx, "status.get", {})).toEqual({ status: null, presence: null });
  });

  it("refuses a bad parameter as bad_request named by it, and a secret unless force", async () => {
    const { ctx, node } = fake();
    await expect(callApi(ctx, "status.set", { text: "x".repeat(61) })).rejects.toMatchObject({ code: "bad_request", message: "text is up to 60 characters, not 61 characters" });
    // 10 MiB was cleaned whole before it was counted, a second the daemon answered no one else: far past 60 characters
    // as given (64 units a character), it is refused unread, counted as given; up to that, what cleaning drops still goes.
    const huge = "hello there ".repeat(Math.ceil(10 * 1024 * 1024 / 12));
    await expect(callApi(ctx, "status.set", { text: huge })).rejects.toMatchObject({ code: "bad_request", message: `text is up to 60 characters, not ${huge.length} characters as given` });
    await expect(callApi(ctx, "status.set", { text: `${" ".repeat(3841)}x` })).rejects.toMatchObject({ code: "bad_request", message: "text is up to 60 characters, not 3842 characters as given" });
    await expect(callApi(ctx, "status.set", { text: "hi", emoji: "a" })).rejects.toMatchObject({ code: "bad_request", message: 'emoji takes one emoji, not "a"' });
    await expect(callApi(ctx, "status.set", { text: "hi", until: Date.now() - 1 })).rejects.toMatchObject({ code: "bad_request", message: "until is a time to come: a status that ended is none" });
    await expect(callApi(ctx, "status.set", { text: "hi", until: "tomorrow" })).rejects.toMatchObject({ code: "bad_request" });
    // Within a year, as the command line's --until: past the last time a Date holds, the picker read "Invalid Date".
    for (const until of [Date.now() + 400 * 86_400_000, 8.64e15 + 1, Number.MAX_SAFE_INTEGER]) {
      await expect(callApi(ctx, "status.set", { text: "hi", until })).rejects.toMatchObject({ code: "bad_request", message: "until is a time within a year from now" });
    }
    await expect(callApi(ctx, "status.set", {})).rejects.toMatchObject({ code: "bad_request", message: "Nothing to set: give a text, emoji or availability" });
    const seed = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
    await expect(callApi(ctx, "status.set", { text: seed })).rejects.toMatchObject({ code: "confirm" });
    expect(node.setOwnStatus).not.toHaveBeenCalled();
    expect(await callApi(ctx, "status.set", { text: seed, force: true })).toMatchObject({ status: { text: seed } });
  });

  it("holds a secret on the engine's own setOwnStatus too, unless force", async () => {
    const { ctx, node } = fake();
    const seed = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";
    const nsec = "nsec1vl029mgpspedva04g90vltkh6fvh240zqtv9k0t9af8935ke9laqsnlfe5";
    for (const text of [seed, nsec]) {
      await expect(callApi(ctx, "engine.call", { method: "setOwnStatus", params: { status: { text } } }))
        .rejects.toMatchObject({ code: "confirm", message: expect.stringMatching(/looks like a secret.*call setOwnStatus with --force/) });
    }
    expect(node.setOwnStatus).not.toHaveBeenCalled();
    await callApi(ctx, "engine.call", { method: "setOwnStatus", params: { status: { text: "At lunch" } } });
    await callApi(ctx, "engine.call", { method: "setOwnStatus", params: { status: { text: seed } }, force: true });
    expect(node.setOwnStatus).toHaveBeenLastCalledWith({ status: { text: seed } });
  });
});

describe("ghostly status set|clear|show", { timeout: 120_000 }, () => {
  const dir = home("own-status");
  let daemon: Running | undefined;
  afterAll(async () => { await daemon?.stop(); });

  it("sets, shows and clears this profile's status as a one-shot, and plain status is unchanged", async () => {
    ok(await ghostly(["--home", dir, "profile", "create", "bot", "--use"]));
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toEqual({ status: null, presence: null });
    const set = ok(await ghostly(["--home", dir, "status", "set", "At", "lunch", "--emoji", "🍕", "--availability", "busy", "--until", "2h"]));
    expect(set).toEqual({ status: { text: "At lunch", emoji: "🍕", availability: "busy", until: expect.any(Number) } });
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toEqual({ ...set, presence: null });
    const plain = ok(await ghostly(["--home", dir, "status"]));
    expect(plain).toMatchObject({ profile: "bot", mode: "one-shot" });
    expect(plain).not.toHaveProperty("status");
    expect(ok(await ghostly(["--home", dir, "status", "clear"]))).toEqual({ status: null });
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toEqual({ status: null, presence: null });
  });

  it("refuses a bad line with exit 2 and changes nothing; plain status still takes no word", async () => {
    ok(await ghostly(["--home", dir, "status", "set", "Here"]));
    expect(error(await ghostly(["--home", dir, "status", "set", "x".repeat(61)]), "usage", 2).message).toBe("<text> is up to 60 characters, not 61 characters");
    expect(error(await ghostly(["--home", dir, "status", "set", "hi", "--until", "yesterday"]), "usage", 2).message).toMatch(/^--until takes/);
    expect(error(await ghostly(["--home", dir, "status", "set", "hi", "--availability", "lunch"]), "usage", 2).message).toMatch(/^--availability takes/);
    expect(error(await ghostly(["--home", dir, "status", "frob"]), "usage", 2).message).toBe("Unknown command: status frob: ghostly status takes clear, set or show (ghostly help status)");
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ status: { text: "Here" } });
  });

  it("goes through a running daemon, which keeps it for the next one-shot", async () => {
    daemon = new Running(["--home", dir, "daemon"]);
    await daemon.waitFor((l) => l.daemon === "ready");
    expect(ok(await ghostly(["--home", dir, "status"]))).toMatchObject({ mode: "daemon" });
    expect(ok(await ghostly(["--home", dir, "status", "set", "On", "call", "--availability", "dnd"]))).toEqual({ status: { text: "On call", emoji: null, availability: "dnd", until: null } });
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ status: { text: "On call", availability: "dnd" }, presence: null });
    // Shown online only while the daemon says it (settings set daemonPresence true), and no more once turned off.
    ok(await ghostly(["--home", dir, "settings", "set", "daemonPresence", "true"]));
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ presence: "active" });
    ok(await ghostly(["--home", dir, "settings", "set", "daemonPresence", "false"]));
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ presence: null });
    ok(await ghostly(["--home", dir, "settings", "set", "daemonPresence", "true"]));
    // Offline (settings set online false) the daemon has no session with anyone: no contact sees its dot.
    ok(await ghostly(["--home", dir, "settings", "set", "online", "false"]));
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ presence: null });
    ok(await ghostly(["--home", dir, "settings", "set", "online", "true"]));
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ presence: "active" });
    await daemon.stop();
    // A one-shot never says it, daemonPresence on or not.
    expect(ok(await ghostly(["--home", dir, "status", "show"]))).toMatchObject({ status: { text: "On call", availability: "dnd" }, presence: null });
    expect(ok(await ghostly(["--home", dir, "status", "clear"]))).toEqual({ status: null });
  });
});
