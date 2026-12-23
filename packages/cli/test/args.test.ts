import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { liftGlobals, nearest, parseArgs } from "../src/args";
import { idSlot, numberSlot, positionals, takesText, COMMANDS, TEXT_COMMANDS } from "../src/commands";
import { sats } from "../src/commands/shared";
import { GhostlyHttpError, TYPING_KINDS, engineError } from "@ghostly/core";
import { asCliError, CliError, EXIT } from "../src/errors";
// covers: headless.cli

/** Base64url values start with "-" one time in 64 (the #208 lesson): fixed ones, never random. */
const HYPHEN_KEY = "-Abc_def-123";
/** The draft id that failed PR #357's CI, and an id that starts with two dashes (one in 4096). */
const HYPHEN_DRAFT = "-wtTajMuVtb91WDQOVyEcg";
const DOUBLE_DASH_ID = "--tTajMuVtb91WDQOVyEc";

describe("the argument parser", () => {
  it("takes an option's value as is, even when it starts with a dash", () => {
    const parsed = parseArgs(["--label", HYPHEN_KEY, "--limit=5", "chat1"], { label: { type: "string", description: "" }, limit: { type: "number", description: "" } });
    expect(parsed).toEqual({ positionals: ["chat1"], options: { label: HYPHEN_KEY, limit: 5 } });
    expect(parseArgs([`--label=${HYPHEN_KEY}`], { label: { type: "string", description: "" } }).options.label).toBe(HYPHEN_KEY);
  });

  it("refuses an option named like a member every object has as unknown, not as one the command takes", () => {
    const list = COMMANDS["chat list"];
    for (const argv of [["--constructor", "x"], ["--toString"], ["--valueOf"], ["--__proto__", "x"], ["--hasOwnProperty=1"], ["--no-constructor"], ["--no-toString"], ["--no-__proto__"]]) {
      expect(() => parseArgs(argv, list.options ?? {}, idSlot(list), { command: "chat list" }), argv.join(" ")).toThrow(new RegExp(`^Unknown option ${argv[0].split("=")[0]} for ghostly chat list`));
    }
  });

  it("refuses a text positional that starts with a dash, unless it comes after --", () => {
    expect(() => parseArgs(["chat", "-oops"], {})).toThrow(/Unknown option -oops/);
    expect(parseArgs(["--profile", "bot", "--", "chat", "-a dash"], {})).toEqual({ positionals: ["chat", "-a dash"], options: { profile: "bot" } });
    const send = TEXT_COMMANDS.send;
    expect(() => parseArgs(["alice", "-oops"], send.options, idSlot(send))).toThrow(/Unknown option -oops/);
    expect(() => parseArgs(["alice", "--stdn"], send.options, idSlot(send))).toThrow(/Unknown option --stdn/);
    expect(() => parseArgs(["abc", "-oops"], COMMANDS["chat rename"].options ?? {}, idSlot(COMMANDS["chat rename"]))).toThrow(/Unknown option -oops/);
    expect(() => parseArgs(["-oops"], COMMANDS["group create"].options!, idSlot(COMMANDS["group create"]))).toThrow(/Unknown option -oops/);
    // A path is not an id: a mistyped flag in its place is refused with the one meant, not taken as the file.
    const credential = COMMANDS["x401 credential add"];
    for (const argv of [["--lable", "work"], ["--lable"]]) {
      expect(() => parseArgs(argv, credential.options!, idSlot(credential)), argv.join(" ")).toThrow(/Unknown option --lable \(did you mean --label\?\)/);
    }
  });

  it("does not print a pasted private key, or a long word, as the unknown option's name", () => {
    const body = Array.from({ length: 6 }, (_, i) => `b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW${i}`);
    const openssh = ["-----BEGIN OPENSSH PRIVATE KEY-----", ...body, "-----END OPENSSH PRIVATE KEY-----"].join("\n");
    const pgp = ["-----BEGIN PGP PRIVATE KEY BLOCK-----", "", ...body, "=Zx3a", "-----END PGP PRIVATE KEY BLOCK-----"].join("\n");
    const long = `--${"x".repeat(410)}`;
    const add = { signer: { type: "string" as const, description: "" } };
    const send = TEXT_COMMANDS.send;
    for (const [argv, spec, slot, command, shown] of [
      [["ssh", openssh, "--signer", "ssh-keygen"], add, undefined, "identity add", /^Unknown option \(a private key\) for ghostly identity add/],
      [["pgp", pgp], add, undefined, "identity add", /^Unknown option \(a private key\) for ghostly identity add/],
      [["ssh", long], add, undefined, "identity add", /^Unknown option \(a 412-character word\) for ghostly identity add/],
      [["alice", openssh], send.options, idSlot(send), "send", /^Unknown option \(a private key\) for ghostly send/],
    ] as const) {
      let message = "";
      try { parseArgs(argv, spec, slot, { command, text: command === "send" }); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(shown);
      expect(message).toMatch(/never paste a private key|character word/);
      for (const line of [...body, "x".repeat(40)]) expect(message).not.toContain(line);
    }
  });

  it("does not print a long or secret-looking word a value refusal quotes", () => {
    const cashu = `cashuB${"o2FteBtodHRwczovL21pbnQuZXhhbXBsZS5jb20".repeat(2)}`;
    const nwc = "nostr+walletconnect://abc?relay=wss://r&secret=0123456789abcdef";
    const seed = "abandon ability able about above absent absorb abstract absurd abuse access accident";
    const refusals: [() => unknown, RegExp][] = [
      [() => sats(cashu), /^<sats> takes a whole number from 1 up, not \(a Cashu token\)$/],
      [() => sats(seed), /^<sats> takes a whole number from 1 up, not \(a 84-character word\)$/],
      [() => sats("abc"), /^<sats> takes a whole number from 1 up, not "abc"$/],
      [() => positionals(COMMANDS["wallet create"], [nwc]), /^<type> takes .*, not \(a wallet connection link\)$/],
      [() => positionals(COMMANDS["chat transport"], ["foo", cashu]), /^<transport> takes .*, not \(a Cashu token\)$/],
      [() => parseArgs(["--limit", cashu], { limit: { type: "number", description: "" } }), /^--limit takes a number, not \(a Cashu token\)$/],
      [() => parseArgs(["--net", "nsec1abc"], { net: { type: "string", description: "", choices: ["a", "b"] } }), /^--net takes a or b, not \(a private key\)$/],
      [() => parseArgs(["--net", "line\nbreak"], { net: { type: "string", description: "", choices: ["a", "b"] } }), /^--net takes a or b, not \(a 10-character word\)$/],
    ];
    for (const [refuse, shown] of refusals) {
      let message = "";
      try { refuse(); } catch (error) { message = (error as Error).message; }
      expect(message).toMatch(shown);
      for (const secret of [cashu, nwc, seed, "nsec1abc", "line\nbreak"]) expect(message).not.toContain(secret);
    }
  });

  it("quotes no typed value whole in a refusal: every one goes through shownValue", async () => {
    const { readdir, readFile } = await import("node:fs/promises");
    const root = resolve(__dirname, "../src");
    const files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith(".ts"));
    const echoes: string[] = [];
    for (const file of files) {
      for (const [i, line] of (await readFile(resolve(root, file), "utf8")).split("\n").entries()) {
        if (/not \$\{[^}]*JSON\.stringify/.test(line)) echoes.push(`${file}:${i + 1}`);
      }
    }
    expect(echoes).toEqual([]);
  });

  it("takes a draft that starts with a dash (identity complete, the #357 failure)", () => {
    const complete = COMMANDS["identity complete"];
    const parsed = parseArgs([HYPHEN_DRAFT, "--stdin"], complete.options!, idSlot(complete));
    expect(parsed).toEqual({ positionals: [HYPHEN_DRAFT], options: { stdin: true } });
    expect(complete.params!(parsed, positionals(complete, parsed.positionals))).toEqual({ draft: HYPHEN_DRAFT, evidenceFile: undefined, stdin: true });
    expect(parseArgs(["--stdin", DOUBLE_DASH_ID], complete.options!, idSlot(complete))).toEqual({ positionals: [DOUBLE_DASH_ID], options: { stdin: true } });
    // The command's own options are still options there, and a mistyped one after the draft is still refused.
    expect(parseArgs(["-p", "bot", "--no-stdin", HYPHEN_DRAFT], complete.options!, idSlot(complete))).toEqual({ positionals: [HYPHEN_DRAFT], options: { profile: "bot", stdin: false } });
    expect(() => parseArgs([HYPHEN_DRAFT, "--stdn"], complete.options!, idSlot(complete))).toThrow(/Unknown option --stdn/);
  });

  it("takes an id that starts with a dash in every positional that names something", () => {
    const named = new Set<string>();
    for (const [name, command] of [...Object.entries(COMMANDS), ...Object.entries(TEXT_COMMANDS)]) {
      const takesId = idSlot(command);
      const slots = command.args ?? [];
      const argv = slots.map((slot, i) => (takesId(i) ? `${i % 2 ? DOUBLE_DASH_ID : HYPHEN_KEY}${i}` : "word"));
      expect(parseArgs(argv, command.options ?? {}, takesId).positionals, name).toEqual(argv);
      slots.forEach((slot, i) => { if (takesId(i)) named.add(slot.replace(/\?$/, "")); });
    }
    // Every kind of generated id a command takes: drafts, proofs, payments, messages, files, groups, calls, devices, …
    expect([...named].sort()).toEqual(["call...", "card", "chat", "device", "draft", "escrow", "file", "group", "group...", "id", "member", "message", "message...", "payment", "service"]);
    // forward: several messages, and --to once per chat or group, a dash-leading id either way.
    expect(parseArgs(["alice", HYPHEN_KEY, DOUBLE_DASH_ID, "--to", "bob", `--to=${HYPHEN_KEY}`, "--to", DOUBLE_DASH_ID, "--wait", "sent"], COMMANDS.forward!.options!, idSlot(COMMANDS.forward!)))
      .toEqual({ positionals: ["alice", HYPHEN_KEY, DOUBLE_DASH_ID], options: { to: ["bob", HYPHEN_KEY, DOUBLE_DASH_ID], wait: "sent" } });
    expect(parseArgs([HYPHEN_KEY, "--limit", "5"], COMMANDS["chat history"].options!, idSlot(COMMANDS["chat history"]))).toEqual({ positionals: [HYPHEN_KEY], options: { limit: 5 } });
    expect(parseArgs([HYPHEN_KEY, "hi", "--force"], TEXT_COMMANDS.send.options, idSlot(TEXT_COMMANDS.send))).toEqual({ positionals: [HYPHEN_KEY, "hi"], options: { force: true } });
    // An id in a trailing optional one (`call answer [<chat|call>]`).
    expect(parseArgs([HYPHEN_KEY, "--rate", "16000"], COMMANDS["call answer"].options!, idSlot(COMMANDS["call answer"]))).toEqual({ positionals: [HYPHEN_KEY], options: { rate: 16000 } });
  });

  it("lets --voice stand alone, taking the next word only when it is a number", () => {
    const { options } = COMMANDS["file send"]!;
    expect(parseArgs(["alice", "note.webm", "--voice"], options!)).toEqual({ positionals: ["alice", "note.webm"], options: { voice: true } });
    expect(parseArgs(["alice", "--voice", "note.webm"], options!)).toEqual({ positionals: ["alice", "note.webm"], options: { voice: true } });
    expect(parseArgs(["alice", "note.webm", "--voice", "4200"], options!).options).toEqual({ voice: 4200 });
    expect(parseArgs(["alice", "note.webm", "--voice=4200", "--name", "hi.webm"], options!).options).toEqual({ voice: 4200, name: "hi.webm" });
    expect(parseArgs(["alice", "note.webm", "--voice", "--name", "hi.webm"], options!).options).toEqual({ voice: true, name: "hi.webm" });
    expect(() => parseArgs(["--voice=soon"], options!)).toThrow(new CliError("usage", "--voice takes a length in milliseconds, not \"soon\""));
  });

  it("answers a length --voice did not take (2s) as its own, not as one argument too many", () => {
    const send = COMMANDS["file send"]!;
    const run = (argv: string[]) => { const parsed = parseArgs(argv, send.options!, idSlot(send)); return positionals(send, parsed.positionals); };
    // Before, "Too many arguments: ghostly file send <chat|group> <path> …", which does not say --voice is the problem.
    for (const [argv, typed] of [[["bob", "v.wav", "--voice", "2s"], "2s"], [["bob", "v.wav", "--voice", "1.5s"], "1.5s"], [["bob", "--voice", "2000ms", "v.wav"], "2000ms"], [["--voice", "2s", "bob", "v.wav"], "2s"]] as const) {
      expect(() => run([...argv]), argv.join(" ")).toThrow(new CliError("usage", `--voice takes a length in milliseconds, not ${JSON.stringify(typed)}`));
    }
    // A word after a lone --voice that the line has room for is still a positional, and a word too many elsewhere is still that.
    expect(run(["bob", "--voice", "v.wav"])).toEqual({ chat: "bob", path: "v.wav" });
    expect(() => run(["bob", "v.wav", "extra", "--voice"])).toThrow(/^Too many arguments: ghostly file send /);
  });

  it("answers a mistyped option an id slot took on a line with a word too many as that option, not as too many", () => {
    const run = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, text: takesText(command), number: numberSlot(command) });
      return positionals(command, parsed.positionals);
    };
    const refusal = (name: string, argv: string[]) => { try { run(name, argv); } catch (error) { return (error as CliError).message; } return "no refusal"; };
    // Before, "Too many arguments: ghostly chat history <chat> [--limit n] …", whose usage line shows the right name.
    expect(refusal("chat history", ["--limt", "5", "alice"])).toBe("Unknown option --limt for ghostly chat history (did you mean --limit? ghostly help chat history)");
    expect(refusal("group show", ["--sho-secret", "team"])).toBe("Unknown option --sho-secret for ghostly group show (did you mean --show-secret? ghostly help group show)");
    expect(refusal("file list", ["--bogus-opt", "alice"])).toBe("Unknown option --bogus-opt for ghostly file list (ghostly help file list)");
    // The same refusal as the same word after the chat, a value written with `=` included.
    for (const [name, before, after] of [
      ["chat history", ["--limt", "5", "alice"], ["alice", "--limt", "5"]],
      ["chat history", ["--limt=5", "alice"], ["alice", "--limt=5"]],
      ["group show", ["--sho-secret", "team"], ["team", "--sho-secret"]],
      ["file list", ["--bogus-opt", "alice"], ["alice", "--bogus-opt"]],
    ] as const) {
      const error = new CliError("usage", refusal(name, [...after]));
      expect(error.message, `${name} ${after.join(" ")}`).toMatch(/^Unknown option /);
      expect(() => run(name, [...before]), `${name} ${before.join(" ")}`).toThrow(error);
    }
    // An id that starts with a dash, with the words the usage has room for, is still the id; a typo after it is still that.
    expect(run("chat history", [HYPHEN_KEY])).toEqual({ chat: HYPHEN_KEY });
    expect(run("chat history", [DOUBLE_DASH_ID, "--limit", "5"])).toEqual({ chat: DOUBLE_DASH_ID });
    expect(run("file list", [HYPHEN_KEY])).toEqual({ chat: HYPHEN_KEY });
    expect(() => run("chat history", [HYPHEN_KEY, "--limt", "5"])).toThrow(new CliError("usage", "Unknown option --limt for ghostly chat history (did you mean --limit? ghostly help chat history)"));
    // Alone, a mistyped option is the chat and fails as not found, as the id slot says; no dash word: still too many.
    expect(run("chat show", ["--bogus-opt"])).toEqual({ chat: "--bogus-opt" });
    expect(() => run("chat history", ["alice", "bob"])).toThrow(/^Too many arguments: ghostly chat history /);
    // A lone option's value is still refused as that value.
    expect(() => run("file send", ["bob", "v.wav", "--voice", "2s"])).toThrow(new CliError("usage", "--voice takes a length in milliseconds, not \"2s\""));
  });

  it("answers an id that starts with a dash on a line with a word too many as too many, not as an unknown option", () => {
    const run = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, text: takesText(command), number: numberSlot(command) });
      return positionals(command, parsed.positionals);
    };
    // Before, "Unknown option -wtTajMuVtb91WDQOVyEcg for ghostly group show": the group's own id named an option.
    for (const [name, argv] of [
      ["group show", [HYPHEN_DRAFT, "extra"]],
      ["chat history", [HYPHEN_KEY, "bob"]],
      ["chat history", [DOUBLE_DASH_ID, "5", "bob"]],
    ] as const) expect(() => run(name, [...argv]), `${name} ${argv.join(" ")}`).toThrow(/^Too many arguments: ghostly /);
    // A word written as an option is (`--limt`, `-limit`, `--sho-secret=true`) is still refused as one.
    expect(() => run("chat history", ["-limit", "5", "alice"])).toThrow(/^Unknown option -limit for ghostly chat history /);
    expect(() => run("group show", ["--sho-secret=true", "team"])).toThrow(/^Unknown option --sho-secret for ghostly group show /);
  });

  it("answers --voice \"$MS\" with MS unset as --voice's empty value, not a word too many or a missing <path>", () => {
    const send = COMMANDS["file send"]!;
    const run = (argv: string[]) => { const parsed = parseArgs(argv, send.options!, idSlot(send)); return positionals(send, parsed.positionals); };
    // Before, "Too many arguments: ghostly file send …" after the path, and "Missing <path>" before it, the path given.
    for (const argv of [["bob", "v.wav", "--voice", ""], ["bob", "--voice", "", "v.wav"]]) {
      expect(() => run(argv), argv.join(" ")).toThrow(new CliError("usage", "--voice takes a length in milliseconds, not \"\""));
    }
  });

  it("takes ids that start with a single dash where the command says ids come, never as text", () => {
    const draft = "-guUzRbBsj7cpq-yPjgCUQ";
    const ids = () => true;
    expect(parseArgs(["identity", draft, "--stdin"], { stdin: { type: "boolean", description: "" } }, ids)).toEqual({ positionals: ["identity", draft], options: { stdin: true } });
    expect(parseArgs([draft, "hello"], {}, (i) => i === 0).positionals).toEqual([draft, "hello"]);
    expect(() => parseArgs(["group", "-oops"], {}, (i) => i === 0)).toThrow(/Unknown option -oops/);
    expect(() => parseArgs(["-x"], {}, ids)).toThrow(/Unknown option -x/);
    // Two dashes too (one id in 4096), except where text comes.
    expect(parseArgs(["--nope"], {}, (i) => i === 0).positionals).toEqual(["--nope"]);
    expect(() => parseArgs(["group", "--nope"], {}, (i) => i === 0)).toThrow(/Unknown option --nope/);
  });

  it("says to put -- before a two-character word that starts with a dash, as it does for a longer one", () => {
    const send = TEXT_COMMANDS.send;
    for (const word of ["-1", "-5", "-ph"]) {
      expect(() => parseArgs(["bob", word, "degrees"], send.options, idSlot(send), { command: "send", text: true }), word)
        .toThrow(new CliError("usage", `Unknown option ${word} for ghostly send (put -- before text that starts with a dash; ghostly help send)`));
    }
    expect(parseArgs(["bob", "--", "-1"], send.options, idSlot(send)).positionals).toEqual(["bob", "-1"]);
    // Only where text comes, and only for a word with one dash: there is no text to put after `--` in these.
    expect(() => parseArgs(["-x"], {}, undefined, { command: "version" })).toThrow(new CliError("usage", "Unknown option -x for ghostly version (ghostly help version)"));
    expect(() => parseArgs(["bob", "--nope"], send.options, idSlot(send), { command: "send", text: true })).toThrow(new CliError("usage", "Unknown option --nope for ghostly send (ghostly help send)"));
  });

  it("takes a negative number where the command takes a number, and refuses it there as <sats>", () => {
    // Before, `wallet receive -5` was "Unknown option -5": an option nobody has, not the amount.
    const params = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, number: numberSlot(command) });
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    for (const [name, argv, shown] of [["wallet receive", ["-5"], "-5"], ["chat pay", ["bob", "-1"], "-1"], ["chat request", ["bob", "-20", "--memo", "x"], "-20"], ["wallet receive", ["0"], "0"], ["wallet receive", ["x"], "\"x\""]] as const)
      expect(() => params(name, [...argv]), `${name} ${argv.join(" ")}`).toThrow(new CliError("usage", `<sats> takes a whole number from 1 up, not ${shown}`));
    expect(params("wallet receive", ["1000"])).toMatchObject({ amount: 1000 });
    expect(params("chat pay", ["bob", "21", "--memo", "-x"])).toMatchObject({ chat: "bob", amount: 21, memo: "-x" });
    // Only a word that starts with a dash and a digit, only in a number's place, and never over a real option.
    expect(numberSlot(COMMANDS["chat pay"])(0)).toBe(false);
    expect(numberSlot(COMMANDS["chat pay"])(1)).toBe(true);
    expect(() => params("chat pay", ["-1", "5"])).toThrow(/^Unknown option -1 for ghostly chat pay/);
    expect(() => params("wallet receive", ["-x"])).toThrow(/^Unknown option -x for ghostly wallet receive/);
    expect(() => params("wallet receive", ["5", "-6"])).toThrow(/^Unknown option -6 for ghostly wallet receive/);
    expect(parseArgs(["-5"], { five: { type: "boolean", short: "5", description: "" } }, undefined, { command: "x", number: () => true })).toEqual({ positionals: [], options: { five: true } });
  });

  // Before, `chat pay payee 1e3` paid 1,000 sats: an amount was read as JavaScript reads a number, so a typo of `2e3`
  // for `23` paid 2,000, and `0x10` paid 16.
  it("reads an amount and a number flag only as decimal digits, refusing 1e3, 0x10, 0b11 and 0o7", () => {
    const params = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, number: numberSlot(command) });
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    for (const typed of ["1e3", "2E3", "0x10", "0b11", "0o7", " 21", "21 ", "+21", "1_000"]) {
      for (const [name, argv] of [["chat pay", ["bob", typed]], ["chat request", ["bob", typed]], ["wallet receive", [typed]]] as const)
        expect(() => params(name, [...argv]), `${name} ${argv.join(" ")}`).toThrow(new CliError("usage", `<sats> takes a whole number from 1 up, not ${JSON.stringify(typed)}`));
      for (const flag of ["amount", "max-fee"])
        expect(() => params("pay", ["lnurl1x", `--${flag}`, typed]), `pay --${flag} ${typed}`).toThrow(new CliError("usage", `--${flag} takes a number, not ${JSON.stringify(typed)}`));
    }
    expect(params("chat pay", ["bob", "0021"])).toMatchObject({ amount: 21 });
    expect(params("pay", ["lnurl1x", "--amount", "1000", "--max-fee", "0"])).toMatchObject({ amount: 1000, maxFee: 0 });
    expect(parseArgs(["--left", "12.5"], COMMANDS["usage send"].options!).options).toEqual({ left: 12.5 });
    expect(parseArgs(["--hold", "-5"], COMMANDS["chat disconnect"].options!).options).toEqual({ hold: -5 });
  });

  it("names the nearest option of the command for a typo, and none for a word near nothing", () => {
    const send = TEXT_COMMANDS.send, history = COMMANDS["chat history"];
    expect(() => parseArgs(["bob", "--wiat", "sent"], send.options, idSlot(send), { command: "send", text: true }))
      .toThrow(new CliError("usage", "Unknown option --wiat for ghostly send (did you mean --wait? ghostly help send)"));
    // `--wiat=sent` too, a single-dash `-wait`, a negated boolean, and a global option.
    expect(() => parseArgs(["bob", "--wiat=sent"], send.options, idSlot(send))).toThrow(new CliError("usage", "Unknown option --wiat (did you mean --wait?)"));
    expect(() => parseArgs(["bob", "-wait"], send.options, idSlot(send), { command: "send", text: true }))
      .toThrow(new CliError("usage", "Unknown option -wait for ghostly send (did you mean --wait? put -- before text that starts with a dash; ghostly help send)"));
    expect(() => parseArgs(["bob", "--no-forse"], send.options, idSlot(send))).toThrow(new CliError("usage", "Unknown option --no-forse (did you mean --no-force?)"));
    expect(() => parseArgs(["bob", "--prety"], history.options!, idSlot(history))).toThrow(new CliError("usage", "Unknown option --prety (did you mean --pretty?)"));
    expect(() => parseArgs(["bob", "--frobnicate"], history.options!, idSlot(history))).toThrow(new CliError("usage", "Unknown option --frobnicate"));
    // Two edits in a short word are another word: `--nope` is not `--home`.
    expect(() => parseArgs(["--nope"], {})).toThrow(new CliError("usage", "Unknown option --nope"));
  });

  // Before, `--no-pretty=true` was "Unknown option --no-pretty (did you mean --no-pretty?)": the word typed itself.
  it("answers a boolean's --no- form with a value as --pretty=maybe is answered", () => {
    const send = TEXT_COMMANDS.send;
    for (const [arg, name] of [["--no-pretty=true", "no-pretty"], ["--no-pretty=", "no-pretty"], ["--no-force=false", "no-force"]]) {
      expect(() => parseArgs(["bob", "hi", arg], send.options, idSlot(send), { command: "send", text: true }), arg).toThrow(new CliError("usage", `--${name} takes no value`));
    }
    expect(() => parseArgs(["--pretty=maybe"], {})).toThrow(new CliError("usage", "--pretty takes no value"));
  });

  // A word whose length is more than 2 away from a name's is more than 2 edits away from it: no distance is worked out.
  // Before, a 100,000-character text that starts with a dash took over a second to be refused (a table per name).
  it("refuses a long word that starts with a dash as fast as a short one", () => {
    const send = TEXT_COMMANDS.send, long = `-${"a".repeat(100_000)}`;
    const started = performance.now();
    expect(() => parseArgs(["bob", long], send.options, idSlot(send), { command: "send", text: true })).toThrow(/^Unknown option \(a 100001-character word\) for ghostly send/);
    expect(nearest(long.slice(1), Object.keys(COMMANDS))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(100);
    expect(nearest(`wait${"x".repeat(2)}`, ["wait", "wai"])).toBe("wait");
  });

  it("knows booleans, --no-, short options, lists and global options anywhere", () => {
    const spec = { force: { type: "boolean" as const, description: "" }, mention: { type: "list" as const, description: "" } };
    expect(parseArgs(["-p", "bot", "g", "--mention", "a", "--no-force", "--mention", "b", "--pretty"], spec).options).toEqual({ profile: "bot", mention: ["a", "b"], force: false, pretty: true });
    expect(() => parseArgs(["--force=maybe"], spec)).toThrow(CliError);
    expect(() => parseArgs(["--nope"], spec)).toThrow(/Unknown option --nope/);
    expect(() => parseArgs(["--mention"], spec)).toThrow(/needs a value/);
    expect(() => parseArgs(["--limit", "ten"], { limit: { type: "number", description: "" } })).toThrow(/takes a number/);
  });

  it("refuses a number option given as \"\" (an unset variable) as it refuses \"abc\", never reading it as 0", () => {
    // Number("") is 0: `usage send --all --left ""` posted "0% left" to every chat, `listen --since ""` replayed the journal.
    for (const [name, option] of [["usage send", "left"], ["task send", "progress"], ["events", "since"], ["chat disconnect", "hold"], ["typing", "for"]] as const) {
      const command = COMMANDS[name] ?? TEXT_COMMANDS[name];
      for (const argv of [[`--${option}`, ""], [`--${option}`, " "], [`--${option}=`]]) {
        expect(() => parseArgs(["x", ...argv], command.options!, idSlot(command)), `${name} ${argv.join(" ")}`).toThrow(new CliError("usage", `--${option} takes a number, not ${JSON.stringify(argv[1] ?? "")}`));
      }
    }
    // `listen` parses with its own spec in main.ts, through the same parser.
    expect(() => parseArgs(["--since", ""], { since: { type: "number", description: "" } })).toThrow(/^--since takes a number, not ""$/);
    expect(parseArgs(["--left", "0"], COMMANDS["usage send"].options!).options).toEqual({ left: 0 });
  });

  it("refuses a word a flag does not take as a usage error that names the flag and its words, before the profile opens", () => {
    // Before, the API answered after the profile opened: bad_request (exit 1), "network must be one of mainnet, testnet".
    const refused = (name: string, argv: string[], message: string) => {
      const command = COMMANDS[name] ?? TEXT_COMMANDS[name];
      expect(() => parseArgs(["x", ...argv], command.options!, idSlot(command)), `${name} ${argv.join(" ")}`).toThrow(new CliError("usage", message));
    };
    for (const name of ["wallet list", "wallet history", "wallet create", "wallet remove", "wallet address", "wallet receive", "pay", "chat pay", "chat request", "lightning default"])
      refused(name, ["--network", "weird"], "--network takes mainnet or testnet, not \"weird\"");
    refused("wallet list", ["--network=Testnet"], "--network takes mainnet or testnet, not \"Testnet\"");
    refused("wallet list", ["--network", ""], "--network takes mainnet or testnet, not \"\"");
    refused("send", ["--wait", "weird"], "--wait takes none, sent or delivered, not \"weird\"");
    refused("group send", ["--wait", "delivered"], "--wait takes none or sent, not \"delivered\"");
    refused("edit", ["--wait", "sent"], "--wait takes none or confirmed, not \"sent\"");
    refused("task update", ["t", "--wait", "delivered"], "--wait takes none, confirmed or sent, not \"delivered\"");
    refused("chat wait", ["--until", "weird"], "--until takes live, text or paired, not \"weird\"");
    refused("chat request", ["1", "--rail", "onchain"], "--rail takes cashu or lightning, not \"onchain\"");
    refused("chat request", ["1", "--method", "weird"], "--method takes cashu, arkade, usdt, bark, bitcoin, fedimint or spark, not \"weird\"");
    refused("chat pay-request", ["p", "--via", "cashu"], "--via takes lightning, not \"cashu\"");
    // The words each takes still go through as given.
    expect(parseArgs(["--network", "mainnet"], COMMANDS["wallet list"].options!).options).toEqual({ network: "mainnet" });
    expect(parseArgs(["--wait=delivered"], TEXT_COMMANDS.send.options!).options).toEqual({ wait: "delivered" });
    expect(parseArgs(["--until", "paired"], COMMANDS["chat wait"].options!).options).toEqual({ until: "paired" });
  });

  it("moves global options given before the command after it", () => {
    expect(liftGlobals(["--home", "/h", "-p", "bot", "--pretty", "send", "c", "hi"])).toEqual(["send", "c", "hi", "--home", "/h", "-p", "bot", "--pretty"]);
    expect(liftGlobals(["--profile=bot", "chat", "list"])).toEqual(["chat", "list", "--profile=bot"]);
    expect(liftGlobals(["send", "--home", "/h"])).toEqual(["send", "--home", "/h"]);
    expect(liftGlobals(["--home", "/h", "send", "c", "--", "-dash"])).toEqual(["send", "c", "--home", "/h", "--", "-dash"]);
    // A global boolean's `--no-` form moves as the option itself does; `--no-home` names no option and stays.
    expect(liftGlobals(["--no-pretty", "status"])).toEqual(["status", "--no-pretty"]);
    expect(parseArgs(liftGlobals(["--no-pretty", "status"]).slice(1), {})).toEqual({ positionals: [], options: { pretty: false } });
    expect(liftGlobals(["--no-home", "status"])).toEqual(["--no-home", "status"]);
  });

  it("a global option before the command never lands between an option and its value", () => {
    // They went just before the first `--`, also when that `--` is an option's value: `--pretty profile set --name --`
    // read `--name --pretty`, and the name contacts see became "--pretty".
    const lifted = liftGlobals(["--pretty", "profile", "set", "--name", "--"]);
    expect(lifted).toEqual(["profile", "set", "--pretty", "--name", "--"]);
    expect(parseArgs(lifted.slice(2), { name: { type: "string", description: "" } })).toEqual({ positionals: [], options: { pretty: true, name: "--" } });
    const edit = liftGlobals(["-p", "bot", "edit", "c", "m", "--text", "--"]);
    expect(parseArgs(edit.slice(1), { text: { type: "string", description: "" } })).toEqual({ positionals: ["c", "m"], options: { profile: "bot", text: "--" } });
    // Before the first option, and so before the `--` that ends them; an id that starts with a dash stays the id.
    expect(liftGlobals(["--pretty", "send", "c", "--reply", "m1", "--", "-x"])).toEqual(["send", "c", "--pretty", "--reply", "m1", "--", "-x"]);
    const show = liftGlobals(["--pretty", "chat", "show", HYPHEN_KEY]);
    expect(parseArgs(show.slice(2), {}, () => true)).toEqual({ positionals: [HYPHEN_KEY], options: { pretty: true } });
    // The command stays the first word, also when it is `--version`; a `--` right away still ends the options.
    expect(liftGlobals(["--pretty", "--version"])).toEqual(["--version", "--pretty"]);
    expect(liftGlobals(["--pretty", "--", "send"])).toEqual(["--pretty", "--", "send"]);
  });

  it("takes a file by its id alone, or after its chat, for every file command", () => {
    const params = (name: string, values: string[]) => COMMANDS[name].params!({ positionals: values, options: {} }, positionals(COMMANDS[name], values));
    for (const action of ["accept", "decline", "pause", "resume", "cancel", "resend", "request"]) {
      expect(params(`file ${action}`, ["c1-in-x"])).toEqual({ file: "c1-in-x", action });
      expect(params(`file ${action}`, ["alice", "c1-in-x"])).toEqual({ chat: "alice", file: "c1-in-x", action });
      expect(COMMANDS[`file ${action}`].usage).toBe(`file ${action} [<chat>] <file>`);
    }
    expect(params("file save", ["c1-in-x"])).toMatchObject({ file: "c1-in-x", force: false });
    expect(params("file save", ["alice", "c1-in-x"])).toMatchObject({ chat: "alice", file: "c1-in-x" });
    expect(params("file wait", ["c1-in-x"])).toEqual({ file: "c1-in-x" });
    expect(COMMANDS["file wait"].params!({ positionals: [], options: { timeout: 5 } }, { chat: "alice", file: "f" })).toEqual({ chat: "alice", file: "f", timeout: 5 });
  });

  it("names positionals, joins a trailing one, and says what is missing", () => {
    expect(positionals(COMMANDS["chat rename"], ["abc", "My", "bot"])).toEqual({ chat: "abc", name: "My bot" });
    expect(positionals(COMMANDS["chat rename"], ["abc"])).toEqual({ chat: "abc", name: undefined });
    expect(COMMANDS["file resend"].params!({ positionals: [], options: {} }, positionals(COMMANDS["file resend"], ["c1-out-x"]))).toEqual({ file: "c1-out-x", action: "resend" });
    expect(COMMANDS["file request"].params!({ positionals: [], options: {} }, positionals(COMMANDS["file request"], ["c1-in-y"]))).toEqual({ file: "c1-in-y", action: "request" });
    expect(() => positionals(COMMANDS["message delete"], ["abc"])).toThrow(/Missing <message>/);
    expect(() => positionals(COMMANDS["file accept"], [])).toThrow(/Missing <file>/);
    expect(() => positionals(COMMANDS["file accept"], ["a", "b", "c"])).toThrow(/Too many/);
    expect(() => positionals(COMMANDS["chat show"], ["a", "b"])).toThrow(/Too many/);
  });

  it("refuses a word an argument does not take as a usage error that names the argument and its words, before the profile opens", () => {
    // Before, the API answered after the profile opened: bad_request (exit 1), "type must be one of cashu, lightning, …".
    const refused = (name: string, values: string[], message: string) =>
      expect(() => positionals(COMMANDS[name], values), `${name} ${values.join(" ")}`).toThrow(new CliError("usage", message));
    const types = "cashu, lightning, arkade, bark, spark, bitcoin, fedimint or usdt";
    for (const name of ["wallet create", "wallet remove"]) refused(name, ["weird"], `<type> takes ${types}, not "weird"`);
    refused("wallet faucet", ["weird"], "<type> takes cashu, lightning or usdt, not \"weird\"");
    refused("wallet create", ["Cashu"], `<type> takes ${types}, not "Cashu"`);
    refused("wallet address", ["cashu"], "<type> takes bitcoin, arkade, spark or usdt, not \"cashu\"");
    refused("chat accept", ["bob", "weird"], "<method> takes cashu, lightning, arkade, usdt, bark, bitcoin, fedimint or spark, not \"weird\"");
    refused("chat transport", ["bob", "weird"], "<transport> takes auto, dht, webrtc, iroh, hyperdht, webrtc/1, iroh/1 or hyperdht/1, not \"weird\"");
    refused("chat transport", ["bob", "constructor"], "<transport> takes auto, dht, webrtc, iroh, hyperdht, webrtc/1, iroh/1 or hyperdht/1, not \"constructor\"");
    // A missing or "" one is still the missing argument, and the words each takes go through as given.
    expect(() => positionals(COMMANDS["wallet create"], [""])).toThrow(/^Missing <type>/);
    expect(positionals(COMMANDS["wallet create"], ["spark"])).toEqual({ type: "spark" });
    expect(positionals(COMMANDS["wallet address"], ["usdt"])).toEqual({ type: "usdt" });
    expect(positionals(COMMANDS["chat accept"], ["bob", "lightning"])).toEqual({ chat: "bob", method: "lightning" });
    expect(positionals(COMMANDS["chat accept"], ["bob"])).toEqual({ chat: "bob" });
    const accept = (...argv: string[]) => { const c = COMMANDS["chat accept"], parsed = parseArgs(argv, c.options ?? {}); return c.params!(parsed, positionals(c, parsed.positionals)); };
    // With no method it asks what the chat takes; --off or --networks there would change nothing without a word.
    expect(accept("bob")).toEqual({ chat: "bob" });
    expect(() => accept("bob", "--off")).toThrow(new CliError("usage", "--off and --networks change one method: ghostly chat accept <chat> <method> [--off] [--networks mainnet,testnet]"));
    expect(() => accept("bob", "--networks", "testnet")).toThrow(/^--off and --networks change one method/);
    expect(accept("bob", "cashu", "--off")).toEqual({ chat: "bob", method: "cashu", on: false, networks: undefined });
    // A word --networks does not take is a usage error before the profile opens. Before, the API answered it after the
    // one-shot had opened the profile and asked the relays: bad_request (exit 1), "networks must list mainnet and/or testnet".
    for (const networks of ["foo", "Testnet", "testnet,foo", "testnet;mainnet"]) expect(() => accept("bob", "cashu", "--networks", networks), networks).toThrow(new CliError("usage", `--networks takes mainnet, testnet or mainnet,testnet, not ${JSON.stringify(networks)}`));
    for (const networks of ["", ",", " , "]) expect(() => accept("bob", "cashu", "--networks", networks), JSON.stringify(networks)).toThrow(new CliError("usage", `--networks takes mainnet, testnet or mainnet,testnet (to stop taking it: --off), not ${JSON.stringify(networks)}`));
    expect(accept("bob", "cashu", "--networks", "mainnet, testnet")).toEqual({ chat: "bob", method: "cashu", on: true, networks: ["mainnet", "testnet"] });
    expect(accept("bob", "cashu", "--networks", "testnet")).toEqual({ chat: "bob", method: "cashu", on: true, networks: ["testnet"] });
    expect(positionals(COMMANDS["chat transport"], ["bob", "iroh/1"])).toEqual({ chat: "bob", transport: "iroh/1" });
  });

  it("react and group react refuse an <emoji> that is not one emoji as a usage error, before the profile opens", () => {
    const params = (name: string, ...argv: string[]) => { const c = COMMANDS[name], parsed = parseArgs(argv, c.options ?? {}); return c.params!(parsed, positionals(c, parsed.positionals)); };
    for (const [name, target] of [["react", "bob"], ["group react", "team"]]) {
      // Before, a one-shot opened the profile and went online, then the engine answered "A reaction is one emoji" (exit 1).
      for (const emoji of ["notanemoji", "ab", "1", "👍👍", "👍 👍", ":+1:"]) {
        expect(() => params(name, target, "m1", ...emoji.split(" ")), `${name} ${emoji}`).toThrow(new CliError("usage", `<emoji> takes one emoji, not ${JSON.stringify(emoji)}`));
      }
      for (const argv of [[target, "m1"], [target, "m1", ""]]) expect(() => params(name, ...argv), `${name} ${JSON.stringify(argv)}`).toThrow(new CliError("usage", "Give one emoji, or --remove to take yours back"));
      for (const emoji of ["👍", "❤", "👨‍👩‍👧", "🇧🇷"]) expect(params(name, target, "m1", emoji).emoji, `${name} ${emoji}`).toBe(emoji);
      expect(params(name, target, "m1", "--remove").remove).toBe(true);
    }
  });

  it("a required positional given as \"\" is the usage error a missing one is, before the profile opens, in every command", () => {
    expect(() => positionals(COMMANDS["chat show"], [""])).toThrow(/^Missing <chat>: ghostly chat show <chat>/);
    expect(() => positionals(COMMANDS["file accept"], ["", "f"])).toThrow(/^Missing <chat>/);
    expect(() => positionals(COMMANDS["group create"], ["", ""])).toThrow(/^Missing <name>/);
    // `chat rename <chat> ""` gives the chat back the contact's name, by design.
    expect(positionals(COMMANDS["chat rename"], ["abc", ""])).toEqual({ chat: "abc", name: "" });
    expect(positionals(COMMANDS["chat rename"], ["abc"])).toEqual({ chat: "abc", name: undefined });
    // So the usage line shows a `name...?` that may be left out as optional: `chat rename <chat> <name...>` read as required.
    const shownRequired = Object.entries({ ...COMMANDS, ...TEXT_COMMANDS }).flatMap(([name, command]) => {
      const last = command.args?.at(-1);
      return last?.endsWith("...?") && command.usage.split(/\s+/).includes(`<${last.slice(0, -1)}>`) ? [name] : [];
    });
    expect(shownRequired).toEqual([]);
    // Before: 63 commands opened the profile, then answered bad_request "<param> is required" (exit 1).
    const sweep = Object.entries({ ...COMMANDS, ...TEXT_COMMANDS }).flatMap(([name, command]) => {
      // Every positional but a leading optional one (`[<chat>] <file>`) gets a word.
      const given = (command.args ?? []).filter((arg) => !arg.endsWith("?") || arg.endsWith("...?"));
      return given.flatMap((arg, at) => {
        if (arg.endsWith("?")) return [];
        const values = given.map((_, i) => (i === at ? "" : "x"));
        try {
          positionals(command, values);
          return [`${name} <${arg}>`];
        } catch (error) {
          return error instanceof CliError && error.code === "usage" && /^Missing </.test(error.message) ? [] : [`${name} <${arg}>: ${String(error)}`];
        }
      });
    });
    expect(sweep).toEqual([]);

    // The name in "Missing <x>" is the one the usage line shows: `chat pay bob` said <amount> for `<sats>`.
    const unnamed = Object.entries({ ...COMMANDS, ...TEXT_COMMANDS }).flatMap(([name, command]) => {
      const given = (command.args ?? []).filter((arg) => !arg.endsWith("?") || arg.endsWith("...?"));
      return given.flatMap((arg, at) => {
        if (arg.endsWith("?")) return [];
        try {
          positionals(command, given.map((_, i) => (i === at ? "" : "x")));
          return [];
        } catch (error) {
          const shown = /^Missing <([^>]+)>: /.exec((error as Error).message)?.[1];
          return shown !== undefined && (command.usage.includes(`<${shown}>`) || command.usage.includes(`<${shown}...>`)) ? [] : [`${name}: ${(error as Error).message}`];
        }
      });
    });
    expect(unnamed).toEqual([]);
    expect(() => positionals(COMMANDS["chat pay"], ["bob"])).toThrow(/^Missing <sats>: ghostly chat pay <chat> <sats>/);
    expect(() => positionals(COMMANDS["service add"], ["web", ""])).toThrow(/^Missing <http:\/\/127\.0\.0\.1:port>: /);
    expect(() => positionals(COMMANDS["file accept"], [])).toThrow(/^Missing <file>: /);
    expect(() => positionals(COMMANDS["file accept"], ["", "f"])).toThrow(/^Missing <chat>: /);

    // A path given as "" read the current folder: `profile picture ""` said "No file <cwd>".
    const params = (name: string, values: string[], options: Record<string, string | boolean> = {}) => COMMANDS[name].params!({ positionals: values, options }, positionals(COMMANDS[name], values));
    expect(() => params("profile picture", [""])).toThrow(/^Missing <jpeg>/);
    expect(() => params("group picture", ["g", ""])).toThrow(/^Missing <jpeg>/);
    expect(params("profile picture", [""], { clear: true })).toEqual({ path: undefined, clear: true });
    expect(() => params("identity complete", ["d"], { "evidence-file": "" })).toThrow(/^A path given as "" names no file/);
  });

  it("says a required name, path or --to is missing as a usage error, before anything opens", () => {
    const params = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command));
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    const usage = (name: string, argv: string[], message: string) => {
      let error: unknown;
      try { params(name, argv); } catch (caught) { error = caught; }
      expect(error, name).toBeInstanceOf(CliError);
      expect((error as CliError).code, name).toBe("usage");
      expect((error as CliError).message, name).toBe(message);
    };
    usage("group create", [], "Missing <name>: ghostly group create <name...> [--mesh] [--force]");
    usage("group create", ["--mesh"], "Missing <name>: ghostly group create <name...> [--mesh] [--force]");
    usage("group rename", ["g1"], "Missing <name>: ghostly group rename <group> <name...> [--force] [--wait none|sent] [--timeout s] [--show-secret]");
    usage("lightning rename", ["c1"], "Missing <name>: ghostly lightning rename <card> <name...> [--network testnet]");
    usage("profile picture", [], `Missing <jpeg>: ghostly ${COMMANDS["profile picture"].usage}`);
    usage("group picture", ["g1"], `Missing <jpeg>: ghostly ${COMMANDS["group picture"].usage}`);
    // app send's own check of its message sits behind the positional one (which prints the same line): called directly.
    expect(() => COMMANDS["app send"].params!(parseArgs([], {}), { chat: "bob", ref: "chess", data: undefined }))
      .toThrow(new CliError("usage", `The message is needed, as JSON or - for stdin: ghostly ${COMMANDS["app send"].usage}`));
    usage("forward", ["g1"], `Missing <message>: ghostly ${COMMANDS.forward.usage}`);
    usage("forward", ["g1", "m1"], `Missing --to: ghostly ${COMMANDS.forward.usage}`);
    // Auto-answer's chats and rate are only kept when it goes on: elsewhere they would be dropped without a word.
    usage("call auto", ["--from", "bob"], "--from and --rate go with on: ghostly call auto on --from <chat>");
    usage("call auto", ["--rate", "16000"], "--from and --rate go with on: ghostly call auto on --from <chat>");
    usage("call auto", ["off", "--from", "bob", "--rate", "16000"], "--from and --rate go with on: ghostly call auto on --from <chat>");
    expect(params("call auto", ["on", "--from", "bob", "--rate", "16000"])).toEqual({ on: true, from: ["bob"], rate: 16000 });
    expect(params("call auto", ["off"])).toEqual({ on: false });
    // The help names what --from takes: a name the contact chose is refused there.
    expect(COMMANDS["call auto"].options?.from.description).toMatch(/id.*key.*label.*chat rename/);
    // "" (an unset variable in a script) names no chat: before, it was a prefix of every id and took the only chat.
    usage("forward", ["bob", "m1", "--to", ""], "--to \"\" names no chat or group");
    usage("forward", ["bob", "m1", "--to", "alice", "--to", "group:"], "--to \"group:\" names no chat or group");
    usage("forward", ["bob", "m1", "--to", " "], "--to \" \" names no chat or group");
    usage("call auto", ["on", "--from", ""], "--from \"\" names no chat");
    expect(params("forward", ["bob", "m1", "--to", "group:g1"])).toMatchObject({ to: ["group:g1"] });
    // What may be left out still may: a picture cleared, a chat's own name back, a reaction taken back, the only call.
    expect(params("profile picture", ["--clear"])).toEqual({ path: undefined, clear: true });
    expect(params("group picture", ["g1", "--clear"])).toEqual({ group: "g1", path: undefined, clear: true });
    expect(params("chat rename", ["abc"])).toEqual({ chat: "abc", name: "" });
    expect(params("react", ["alice", "peer_x", "--remove"])).toMatchObject({ emoji: undefined, remove: true });
    expect(params("call hangup", [])).toEqual({ call: undefined });
    expect(params("call auto", [])).toEqual({});
    expect(positionals(TEXT_COMMANDS.send, ["alice"])).toEqual({ chat: "alice", text: undefined });
    expect(params("forward", ["g1", "m1", "m2", "--to", "bob"])).toMatchObject({ chat: "g1", messages: ["m1", "m2"], to: ["bob"] });
  });

  it("says an escrow or on-chain withdrawal flag left out or out of range as a usage error that names the flag", () => {
    const params = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command), { command: name, number: numberSlot(command) });
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    const usage = (name: string, argv: string[], message: string) => {
      let error: unknown;
      try { params(name, argv); } catch (caught) { error = caught; }
      expect(error, `${name} ${argv.join(" ")}`).toBeInstanceOf(CliError);
      expect((error as CliError).code, `${name} ${argv.join(" ")}`).toBe("usage");
      expect((error as CliError).message, `${name} ${argv.join(" ")}`).toBe(message);
    };
    // Before, the API answered once the profile had opened, exit 1, in its parameter's words: "feeRate must be a number
    // from 1 to 9007199254740991", "reason is required"; and `escrow list --state funded` listed nothing, exit 0.
    for (const [name, argv] of [
      ["escrow fund", ["e1"]], ["escrow release", ["e1"]], ["escrow refund", ["e1"]], ["escrow arbitrate", ["e1"]], ["escrow sweep", ["e1", "tb1qx"]],
    ] as const) {
      usage(name, [...argv, "--auto-approve-sats", "-1"], "--auto-approve-sats takes a whole number of sats from 0 up, not -1");
      usage(name, [...argv, "--timeout", "0"], "--timeout takes a number of seconds from 1 to 3600, not 0");
      expect(params(name, [...argv, "--auto-approve-sats", "0", "--timeout", "3600"])).toMatchObject({ autoApproveSats: 0, timeout: 3600 });
      // `escrow fund` takes no --fee-rate: the connected wallet prices the deposit.
      if (name === "escrow fund") continue;
      usage(name, [...argv, "--fee-rate", "0.5"], "--fee-rate takes a fee rate in sat/vB from 1 up, not 0.5");
      expect(params(name, [...argv, "--fee-rate", "2"])).toMatchObject({ feeRate: 2 });
      usage(name, [...argv, "--max-fee-percent", "20"], "--max-fee-percent takes a percent from 0.1 to 10, not 20");
    }
    usage("escrow fund", ["e1", "--amount", "0"], "--amount takes a whole number of sats from 1 up, not 0");
    usage("escrow fund", ["e1", "--max-fee", "0.5"], "--max-fee takes a whole number of sats from 0 up, not 0.5");
    const propose = ["bob", "1000", "--title", "Logo"];
    usage("escrow propose", [...propose, "--seller-bond", "1.5"], "--seller-bond takes a whole number of sats from 0 up, not 1.5");
    usage("escrow propose", [...propose, "--min-confirmations", "0"], "--min-confirmations takes a whole number from 1 to 144, not 0");
    usage("escrow propose", [...propose, "--timelock-blocks", "52561"], "--timelock-blocks takes a number of blocks from 0 to 52560, not 52561");
    usage("escrow propose", [...propose, "--deadline-at", "-1"], "--deadline-at takes a time in milliseconds from 0 up, not -1");
    usage("escrow market post", ["bob", "--type", "offer", "--title", "Logo", "--price-sats", "-5"], "--price-sats takes a whole number of sats from 0 up, not -5");
    usage("escrow list", ["--state", "funded"], "--state takes proposed, joined, funded_mempool, funded_confirmed, settling, disputed, settled or cancelled, not \"funded\"");
    expect(params("escrow list", ["--state", "funded_confirmed"])).toMatchObject({ state: "funded_confirmed" });
    const noReason = "Missing --reason: ghostly escrow dispute <escrow> --reason <text> (or the reason on stdin with --stdin)";
    usage("escrow dispute", ["e1"], noReason);
    usage("escrow dispute", ["e1", "--reason", ""], "--reason needs a reason");
    expect(params("escrow dispute", ["e1", "--stdin"])).toMatchObject({ reason: undefined, stdin: true });
    expect(params("escrow dispute", ["e1", "--reason", "Late"])).toMatchObject({ reason: "Late" });
    usage("wallet withdraw-onchain", ["1000", "--fee-rate", "0"], "--fee-rate takes a fee rate in sat/vB from 1 to 5000, not 0");
    expect(params("wallet withdraw-onchain", ["1000", "--fee-rate", "12"])).toMatchObject({ feeRate: 12 });
  });

  it("says a flag left out or out of range as a usage error that names the flag, not the API's parameter", () => {
    const params = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command));
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    const usage = (name: string, argv: string[], message: string) => {
      let error: unknown;
      try { params(name, argv); } catch (caught) { error = caught; }
      expect(error, name).toBeInstanceOf(CliError);
      expect((error as CliError).code, name).toBe("usage");
      expect((error as CliError).message, name).toBe(message);
    };
    usage("button update", ["alice", "m1"], `Give --chosen, --close or --text: ghostly ${COMMANDS["button update"].usage}`);
    usage("button update", ["alice", "m1", "--wait", "confirmed", "--text", ""], `Give --chosen, --close or --text: ghostly ${COMMANDS["button update"].usage}`);
    usage("chat verify", ["alice"], `--code is needed: ghostly ${COMMANDS["chat verify"].usage}`);
    usage("chat verify", ["alice", "--code", " "], `--code is needed: ghostly ${COMMANDS["chat verify"].usage}`);
    for (const [name, target] of [["typing", "alice"], ["group typing", "g1"]] as const) {
      usage(name, [target, "--for", "9999"], "--for takes a number of seconds from 1 to 600, not 9999");
      usage(name, [target, "--for", "0"], "--for takes a number of seconds from 1 to 600, not 0");
      usage(name, [target, "--stop", "--for", "30"], "--for keeps it on: not with --stop");
      expect(params(name, [target, "--for", "600"])).toMatchObject({ for: 600, stop: false });
      expect(params(name, [target, "--stop"])).toMatchObject({ for: undefined, stop: true });
      // A kind no typing takes: before, the API answered after the profile opened ("kind must be one of …", exit 1).
      usage(name, [target, "--kind", "foo"], "--kind takes typing, recording or thinking, not \"foo\"");
      // The status and a stop's kind or status, as `status set` checks its text: before, the API answered after the
      // profile opened (`bad_request`, exit 1) in its socket words, with no count.
      usage(name, [target, "--status", "x".repeat(41)], "--status is up to 40 characters, not 41 characters");
      usage(name, [target, "--status", "see https://x.example"], "--status is plain text: no link or markup");
      usage(name, [target, "--status", "\u202E\u200B"], "--status needs a character that shows");
      usage(name, [target, "--stop", "--kind", "thinking"], "--kind goes with a start, not with --stop");
      usage(name, [target, "--stop", "--status", "done"], "--status goes with a start, not with --stop");
      // Blank is no status, as "" is: it was refused as "no link or markup".
      for (const status of ["   ", "\t \n", ""]) {
        expect(params(name, [target, "--status", status]), JSON.stringify(status)).toMatchObject({ status: undefined, stop: false });
        expect(params(name, [target, "--stop", "--status", status])).toMatchObject({ status: undefined, stop: true });
      }
      expect(params(name, [target, "--status", "Reading the thread"])).toMatchObject({ status: "Reading the thread" });
      usage(name, [target, "--kind", ""], "--kind takes typing, recording or thinking, not \"\"");
      expect(COMMANDS[name].options!.kind.choices).toEqual(TYPING_KINDS);
      expect(params(name, [target, "--kind", "recording"])).toMatchObject({ kind: "recording" });
    }
    // A rate no call takes: before, the API's own check answered after the profile opened ("rate must be …", exit 1),
    // and `call answer` only once a call rang.
    for (const [name, argv] of [["call start", ["alice"]], ["call answer", []], ["call answer", ["alice"]], ["call auto", ["on"]]] as const) {
      usage(name, [...argv, "--rate", "44100"], "--rate takes 8000, 12000, 16000, 24000 or 48000, not 44100");
      usage(name, [...argv, "--rate", "0"], "--rate takes 8000, 12000, 16000, 24000 or 48000, not 0");
      expect(params(name, [...argv, "--rate", "16000"])).toMatchObject({ rate: 16000 });
      expect(params(name, [...argv])).toMatchObject({ rate: undefined });
    }
    // A hold, a page or a wait out of the API's range: before, the API's own check answered once the profile had opened
    // (a one-shot went online first), exit 1 in its parameter's words ("hold must be a number from 0 to 10080").
    for (const hold of ["-5", "999999"]) usage("chat disconnect", ["bob", "--hold", hold], `--hold takes a number of minutes from 0 to 10080, not ${hold}`);
    expect(params("chat disconnect", ["bob", "--hold", "0"])).toEqual({ chat: "bob", hold: 0 });
    expect(params("chat disconnect", ["bob", "--hold", "10080"])).toEqual({ chat: "bob", hold: 10080 });
    for (const [name, argv] of [["chat history", ["bob"]], ["group history", ["g1"]], ["wallet history", []]] as const) {
      for (const limit of ["0", "-3", "2.5", "10001"]) usage(name, [...argv, "--limit", limit], `--limit takes a whole number from 1 to 10000, not ${limit}`);
      expect(params(name, [...argv, "--limit", "10000"])).toMatchObject({ limit: 10000 });
    }
    for (const [name, argv] of [["chat wait", ["bob"]], ["file wait", ["f1"]], ["file save", ["f1", "--wait"]]] as const) {
      for (const timeout of ["0", "999999"]) usage(name, [...argv, "--timeout", timeout], `--timeout takes a number of seconds from 1 to 86400, not ${timeout}`);
      expect(params(name, [...argv, "--timeout", "86400"])).toMatchObject({ timeout: 86400 });
    }
    for (const [name, argv] of [
      ["button press", ["bob", "m1", "yes"]], ["button update", ["bob", "m1", "--close"]], ["forward", ["bob", "m1", "--to", "alice"]],
      ["routine send", ["bob", "--name", "Backup", "--schedule", "daily"]], ["routine update", ["bob", "r1"]],
      ["task send", ["bob", "--title", "Build"]], ["task update", ["bob", "t1"]], ["usage send", ["bob", "--left", "40"]],
    ] as const) {
      for (const timeout of ["0", "3601"]) usage(name, [...argv, "--wait", "sent", "--timeout", timeout], `--timeout takes a number of seconds from 1 to 3600, not ${timeout}`);
      expect(params(name, [...argv, "--timeout", "3600"])).toMatchObject({ timeout: 3600 });
    }
    usage("events", ["--since", "-1"], "--since takes a seq from 0 up, not -1");
    usage("events", ["--since", "1.5"], "--since takes a seq from 0 up, not 1.5");
    expect(params("events", [])).toEqual({ since: 0 });
    expect(params("events", ["--since", "7"])).toEqual({ since: 7 });
    // A voice note's length or waveform out of range: before, the API answered after the profile opened (exit 1,
    // "voice must be a number from 1 to 9007199254740991" or one sentence for every case), and --peaks alone was dropped.
    const voice = "--voice takes a length in milliseconds from 1 to 900000 (15 minutes), not";
    usage("file send", ["alice", "a.wav", "--voice", "0"], `${voice} 0`);
    usage("file send", ["alice", "a.wav", "--voice", "-5"], `${voice} -5`);
    usage("file send", ["alice", "a.wav", "--voice", "2.5"], `${voice} 2.5`);
    usage("file send", ["alice", "a.wav", "--voice", "1000000"], `${voice} 1000000`);
    const peaks = "--peaks takes up to 128 numbers from 0 to 255, comma-separated, not";
    usage("file send", ["alice", "a.wav", "--voice", "--peaks", "1,2,999"], `${peaks} "1,2,999"`);
    usage("file send", ["alice", "a.wav", "--voice", "2000", "--peaks", "a,b"], `${peaks} "a,b"`);
    usage("file send", ["alice", "a.wav", "--voice", "--peaks", "1,,2"], `${peaks} "1,,2"`);
    usage("file send", ["alice", "a.wav", "--voice", "--peaks", ""], `${peaks} ""`);
    usage("file send", ["alice", "a.wav", "--voice", "--peaks", new Array(129).fill(1).join(",")], `${peaks} (a 257-character word)`);
    usage("file send", ["alice", "a.wav", "--peaks", "1,2"], "--peaks is a voice note's waveform: not without --voice");
    // A file that is there: `file send` looks at it before the profile opens.
    const sound = import.meta.filename;
    expect(params("file send", ["alice", sound, "--voice"])).toMatchObject({ voice: true, peaks: undefined });
    expect(params("file send", ["alice", sound, "--voice", "900000", "--peaks", "0,40,255"])).toMatchObject({ voice: 900000, peaks: ["0", "40", "255"] });
    expect(params("file send", ["alice", sound])).toMatchObject({ voice: undefined, peaks: undefined });
    // A --mime that is no type went as application/octet-stream with exit 0: the contact got a file to download, not
    // the picture or the text asked for, and nothing said why.
    const mime = "--mime takes a type such as text/plain or image/png, with no parameters, not";
    usage("file send", ["alice", "a.txt", "--mime", "text"], `${mime} "text"`);
    usage("file send", ["alice", "a.txt", "--mime", "bad mime"], `${mime} "bad mime"`);
    usage("file send", ["alice", "a.txt", "--mime", "text/plain; charset=utf-8"], `${mime} "text/plain; charset=utf-8"`);
    usage("file send", ["alice", "a.txt", "--mime", ""], "--mime needs a type");
    expect(params("file send", ["alice", sound, "--mime", "Text/Markdown"])).toMatchObject({ mime: "Text/Markdown" });
    // Each of the three is enough for an update, and a code is taken as typed.
    expect(params("button update", ["alice", "m1", "--chosen", "yes"])).toMatchObject({ chosen: "yes", close: false });
    expect(params("button update", ["alice", "m1", "--close"])).toMatchObject({ close: true });
    expect(params("button update", ["alice", "m1", "--text", "Done"])).toMatchObject({ text: "Done" });
    expect(params("chat verify", ["alice", "--code", "ab cd"])).toEqual({ chat: "alice", code: "ab cd" });
  });

  it("refuses the two sides of an either/or given together, naming both, where before one won without a word", () => {
    const params = (name: string, argv: string[]) => {
      const command = COMMANDS[name];
      const parsed = parseArgs(argv, command.options ?? {}, idSlot(command));
      return command.params!(parsed, positionals(command, parsed.positionals));
    };
    const pairs: [name: string, argv: string[], message: string][] = [
      ["profile picture", ["one.jpg", "--clear"], "--clear removes the picture: not with a <jpeg>"],
      ["group picture", ["g1", "one.jpg", "--clear"], "--clear removes the picture: not with a <jpeg>"],
      ["task send", ["bob", "--title", "t", "--progress", "10", "--steps", "4/5"], "--progress or --steps, not both"],
      ["task update", ["bob", "t1", "--progress", "10", "--steps", "4/5"], "--progress or --steps, not both"],
      ["usage send", ["bob", "--left", "5", "--used", "1", "--limit", "2"], "--left or --used with --limit, not both"],
      ["usage send", ["bob", "--left", "5", "--used", "1"], "--left or --used with --limit, not both"],
      ["group link", ["g1", "--off", "--reset"], "--off turns the link off: not with --reset"],
      ["group hub", ["g1", "m1", "--pin", "--exclude"], "--pin, --exclude or --auto: one of them"],
      ["group hub", ["g1", "m1", "--exclude", "--auto"], "--pin, --exclude or --auto: one of them"],
      ["file save", ["f1", "--dir", "d", "--path", "d/both.txt"], "--path names the file: not with --dir"],
      ["file save", ["f1", "--timeout", "5"], "--timeout is how long --wait waits: not without --wait"],
      ["identity complete", ["d1", "--evidence-file", "proof.txt", "--stdin"], "--evidence-file or --stdin, not both"],
    ];
    for (const [name, argv, message] of pairs) {
      let error: unknown;
      try { params(name, argv); } catch (caught) { error = caught; }
      expect(error, `${name} ${argv.join(" ")}`).toBeInstanceOf(CliError);
      expect((error as CliError).code, name).toBe("usage");
      expect((error as CliError).message, name).toBe(message);
    }
    // Each side alone is taken as before.
    expect(params("profile picture", ["--clear"])).toMatchObject({ path: undefined, clear: true });
    expect(params("group picture", ["g1", "--clear"])).toMatchObject({ clear: true });
    expect(params("task send", ["bob", "--title", "t", "--steps", "4/5"]).card).toMatchObject({ done: 4, total: 5 });
    expect(params("task send", ["bob", "--title", "t", "--progress", "10"]).card).toMatchObject({ progress: 10 });
    expect(params("usage send", ["bob", "--used", "1", "--limit", "2"]).card).toMatchObject({ used: 1, limit: 2 });
    expect(params("usage send", ["bob", "--left", "5"]).card).toMatchObject({ left: 5 });
    expect(params("group link", ["g1", "--reset"])).toEqual({ group: "g1", reset: true });
    expect(params("group link", ["g1", "--off"])).toEqual({ group: "g1", on: false, reset: false });
    for (const role of ["pin", "exclude", "auto"]) expect(params("group hub", ["g1", "m1", `--${role}`])).toMatchObject({ role });
    expect(params("group hub", ["g1", "m1"])).toMatchObject({ role: "auto" });
    expect(params("file save", ["f1", "--dir", "d"])).toMatchObject({ dir: resolve("d"), path: undefined });
    expect(params("file save", ["f1", "--path", "d/one.txt"])).toMatchObject({ dir: undefined, path: resolve("d/one.txt") });
    expect(params("file save", ["f1"])).toMatchObject({ dir: resolve("."), path: undefined });
    expect(params("file save", ["f1", "--wait", "--timeout", "5"])).toMatchObject({ wait: true, timeout: 5 });
    expect(params("identity complete", ["d1", "--evidence-file", "proof.txt"])).toEqual({ draft: "d1", evidenceFile: resolve("proof.txt"), stdin: false });
    expect(params("identity complete", ["d1", "--stdin"])).toEqual({ draft: "d1", evidenceFile: undefined, stdin: true });
    // `-` is stdin, as for --passphrase-file: not a file named "-" in the folder.
    expect(params("identity complete", ["d1", "--evidence-file", "-"])).toEqual({ draft: "d1", evidenceFile: undefined, stdin: true });
    expect(() => params("identity complete", ["d1", "--evidence-file", "-", "--stdin"])).toThrow("--evidence-file or --stdin, not both");
  });
});

describe("errors", () => {
  it("map to exit codes a bot can branch on", () => {
    expect(EXIT).toMatchObject({ engine: 1, usage: 2, not_found: 3, timeout: 4, confirm: 5 });
    expect(asCliError(new Error("A Mainnet payment needs you to confirm it as real money")).code).toBe("confirm");
    expect(asCliError(new Error("boom")).toJSON()).toEqual({ code: "engine", message: "boom" });
    expect(asCliError({ code: "not_found", message: "x" }).code).toBe("not_found");
    // A code is one of the table's own: every object has `constructor`, which is none (and has no exit status).
    expect(asCliError({ code: "constructor", message: "x" }).code).toBe("engine");
  });

  // A host that does not answer was `engine` (exit 1), which a bot reads as the engine failing, and a Lightning
  // address the CLI could not reach said the browser's words ("not allow web apps to read it (CORS)").
  it("say the engine's known errors by what they are: a host not there, one too slow, a wrong value, a refusal", () => {
    const host = { host: "nowhere.example" };
    for (const code of ["mintUnreachable", "hostUnreachable", "networkUnreachable", "usdtRpcUnavailable"] as const)
      expect(asCliError(engineError(code, host)).code, code).toBe("unavailable");
    for (const code of ["hostTimedOut", "networkTimedOut"] as const) expect(asCliError(engineError(code, host)).code, code).toBe("timeout");
    for (const code of ["invalidMintUrl", "mintNotHttps", "invalidMaxFee"] as const) expect(asCliError(engineError(code)).code, code).toBe("bad_request");
    for (const code of ["notEnoughSats", "ecashAlreadySpent"] as const) expect(asCliError(engineError(code)).code, code).toBe("refused");
    // A mint that refused a Lightning payment at once: nothing left the wallet, its own words kept at the end (agents#2253).
    expect(asCliError(engineError("lightningRefused", { reason: "Lightning payment failed: no route" })).toJSON()).toEqual({ code: "refused", message: "The mint refused this Lightning payment, and no sats left your wallet: it is safe to try again. The mint said: Lightning payment failed: no route" });
    expect(asCliError(engineError("lnurlUnreachable", host)).toJSON()).toEqual({ code: "unavailable", message: "Could not reach nowhere.example" });
    // A contact with no wallet was `engine`, telling both sides to update the same release: what to do, and a reason to branch on.
    expect(asCliError(engineError("contactNoWallet")).toJSON()).toEqual({ code: "refused", message: "Your contact has no wallet yet: they need one to pay or be paid (on a CLI: ghostly wallet create cashu)", details: { reason: "contact_no_wallet" } });
    expect(asCliError(engineError("contactNoPayments")).toJSON()).toEqual({ code: "refused", message: "Your contact has payments off in this chat, or needs an updated Ghostly", details: { reason: "contact_payments_off" } });
    // A mint that failed `pay`'s quote or `wallet faucet` (a 500, a closed socket) said only its own words ("internal
    // error"): now it is named, with nothing paid and the next step, its words kept last. `unavailable` (try again
    // later), as `wallet receive`'s; it was `engine`.
    const mint = { host: "testnut.cashu.space", reason: "internal error" };
    expect(asCliError(engineError("mintFailedQuote", mint)).toJSON()).toEqual({ code: "unavailable", message: "testnut.cashu.space could not take this payment right now, and no sats left your wallet: try again later. The mint said: internal error" });
    expect(asCliError(engineError("mintFailedFaucet", mint)).toJSON()).toEqual({ code: "unavailable", message: "testnut.cashu.space could not give test coins right now: try again later. The mint said: internal error" });
    // `wallet receive` at a mint that failed (a 503) said "No mint could create an invoice: down" as `engine`: now the mint
    // is named, with the next step, and it is `unavailable` (try again later), as a mint with no answer at all.
    expect(asCliError(engineError("mintFailedInvoice", { host: "127.0.0.1:4701", reason: "down" })).toJSON()).toEqual({ code: "unavailable", message: "127.0.0.1:4701 could not create an invoice right now: try again later. The mint said: down" });
    // One the table does not name stays the engine's, in its words.
    expect(asCliError(engineError("outcomeUnknown")).toJSON()).toEqual({ code: "engine", message: "Outcome unknown. Check the existing payment; do not send another." });
  });

  // Found in a bug hunt: `chat request bob 100 --method arkade` to a contact with a Cashu wallet only was `engine`, "Your
  // contact has no Testnet Ark wallet", while one with no wallet at all is `refused` with its reason and the next step.
  it("say a contact with no wallet of the way or network asked as a contact with no wallet: refused, its next step", () => {
    const noWallet = (message: string) => asCliError(new Error(message)).toJSON();
    expect(noWallet("Your contact has no Testnet Ark wallet")).toEqual({ code: "refused", message: "Your contact has no Testnet Ark wallet (on a CLI: ghostly wallet create arkade)", details: { reason: "contact_no_wallet" } });
    expect(noWallet("Your contact has no Testnet on-chain Bitcoin wallet")).toEqual({ code: "refused", message: "Your contact has no Testnet on-chain Bitcoin wallet (on a CLI: ghostly wallet create bitcoin)", details: { reason: "contact_no_wallet" } });
    expect(noWallet("Your contact has no Mainnet Cashu wallet")).toEqual({ code: "refused", message: "Your contact has no Mainnet Cashu wallet (on a CLI: ghostly wallet create cashu --network mainnet)", details: { reason: "contact_no_wallet" } });
    for (const rail of ["USDT", "Fedimint", "Spark", "Lightning"]) expect(noWallet(`Your contact has no Testnet ${rail} wallet`).message, rail).toBe(`Your contact has no Testnet ${rail} wallet (on a CLI: ghostly wallet create ${rail.toLowerCase()})`);
    // Bark runs in the app only: no command to give, the reason still.
    expect(noWallet("Your contact has no Testnet Bark wallet")).toEqual({ code: "refused", message: "Your contact has no Testnet Bark wallet", details: { reason: "contact_no_wallet" } });
    // A way of paying the engine does not name keeps its words and code.
    expect(noWallet("Your contact has no Testnet Gold wallet").code).toBe("engine");
  });

  it("say a local path could not be opened as the person's path, not as the engine refusing", async () => {
    // Found in bug hunt r3a: `file save --dir` into a folder that did not exist was `engine`, exit 1, with Node's words.
    const { open } = await import("node:fs/promises");
    const missing = await open("/nonexistent-ghostly-folder/x.bin", "wx").catch((error: unknown) => error);
    expect(asCliError(missing).toJSON()).toEqual({ code: "not_found", message: "No such file or folder: /nonexistent-ghostly-folder/x.bin" });
    expect(asCliError(Object.assign(new Error("EACCES: permission denied"), { code: "EACCES", syscall: "open", path: "/x" })).code).toBe("refused");
    expect(asCliError(Object.assign(new Error("EISDIR: illegal operation"), { code: "EISDIR", syscall: "open", path: "/tmp" })).code).toBe("bad_request");
    // An engine error that only mentions a file keeps its words.
    expect(asCliError(new Error("The file is gone")).code).toBe("engine");
  });

  it("say a change the full disk could not take as unavailable, in the store's words", () => {
    // A daemon on a full disk answered done for a settings change, a chat's label, that a restart then lost.
    const store = Object.assign(new DOMException("No room left on the disk of /home/x/store: free some space, then try again", "QuotaExceededError"), { cause: new Error("ENOSPC") });
    expect(asCliError(store).toJSON()).toEqual({ code: "unavailable", message: "No room left on the disk of /home/x/store: free some space, then try again" });
    // As the engine's `committed` hands it on: its own words, the store's as the cause.
    expect(asCliError(Object.assign(new Error("This device has no room left to save this"), { name: "QuotaExceededError", cause: store })).toJSON())
      .toEqual({ code: "unavailable", message: "No room left on the disk of /home/x/store: free some space, then try again" });
    expect(asCliError(new DOMException("", "QuotaExceededError")).code).toBe("unavailable");
  });

  it("say a contact that could not be reached as unavailable, not as the engine failing", () => {
    // `chat pay` / `chat connect` to a contact that never answers: the link's GhostlyHttpError "unreachable".
    expect(asCliError(new GhostlyHttpError("unreachable", "Could not connect to the peer")).toJSON()).toEqual({ code: "unavailable", message: "Could not connect to the peer" });
    expect(asCliError(new GhostlyHttpError("closed", "Connection closed")).code).toBe("engine");
  });

  // A member's admin-only group commands and an invitation already answered were `engine` (exit 1), the code for the
  // engine failing: a bot could not tell "you are not allowed" from a crash. The engine's own words, as thrown.
  it("say a group refusal as refused, and an invite into a community as a wrong request", () => {
    for (const message of [
      "Only the admin can rename the group", "Only the admin can change the members of this group", "Only the admin can renew the group's secret",
      "Only the admin can hand the admin role over", "Only the admin can share a link to the group", "Only the admin can invite", "Only the admin can choose the group's hubs",
      "Only the admin can change the group's picture", "Only the admin can replace or turn off the group's link", "Only the admin can do that",
      "No invitation to accept", "No invitation to decline",
      // A removed member's (or a former admin's) group rename, rotate, remove, admin, hub or picture.
      "You are no longer in this group",
    ]) expect(asCliError(new Error(message)).toJSON(), message).toEqual({ code: "refused", message });
    const community = "Share the group's link with them: anyone who opens it joins";
    expect(asCliError(new Error(community)).toJSON()).toEqual({ code: "bad_request", message: community });
  });

  // A community's engine says a profile out of the group in its own words: a removal (or a lost place) learned after the
  // CLI's own check, while the command waited for the engine, came back as `engine`, which a bot retries.
  it("say a community's reason a profile is out of the group as refused", () => {
    for (const message of [
      "You were removed from this group", "You left this group", "You are not in this group",
      "Two members let people in at the same moment and yours did not count. Asking to be let in again…",
    ]) expect(asCliError(new Error(message)).toJSON(), message).toEqual({ code: "refused", message });
    // Only the words as the engine throws them: a longer line that merely starts the same stays the engine's.
    expect(asCliError(new Error("You were removed from this group's relay list")).code).toBe("engine");
  });

  // `group invite`'s other refusals were `engine` too: a bot that retries on `unavailable` never retried a contact
  // that was merely offline, and one that alerts on `engine` alerted on a repeated invite.
  it("say an invite to an offline contact as unavailable, and one the group cannot take as refused", () => {
    const away = "This contact is not connected right now. Invite them when they are online.";
    expect(asCliError(new Error(away)).toJSON()).toEqual({ code: "unavailable", message: away });
    for (const message of [
      "This contact is already a member", "A group holds 32 members at most", "Their app does not take part in groups: they need an updated Ghostly first.",
      "Their app takes groups of 8 at most: they need an updated Ghostly first.",
      "This group runs through hubs, which their app does not take part in: they need an updated Ghostly first.",
      "A group grows past 8 only when everyone is on an updated Ghostly. Not seen updated yet: Bob.",
    ])expect(asCliError(new Error(message)).toJSON(), message).toEqual({ code: "refused", message });
  });
});
