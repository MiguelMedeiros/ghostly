import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { APP_WORDS, SPECIAL } from "../src/main";
import { error, ghostly, home, ok } from "./support/cli";
// covers: headless.cli

/** Help per command and per group, as a person or a bot asks for it: `help <words>` or `<words> --help`. */
describe("help", () => {
  it("for a group lists its commands, whichever way it is asked", async () => {
    for (const args of [["help", "file"], ["file", "--help"], ["file", "-h"], ["file", "--help=true"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout).toContain("ghostly file:");
      expect(stdout).toContain("file wait [<chat>] <file> [--timeout s]");
      expect(stdout).toContain("file accept [<chat>] <file>");
      expect(stdout).not.toContain("chat list");
    }
  });

  it("for one command shows its usage, what it does and its options", async () => {
    for (const args of [["help", "file", "save"], ["file", "save", "--help"], ["file", "save", "c1-in-x", "--help"], ["file", "save", "c1-in-x", "--help=true"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout).toContain("Usage: ghostly file save [<chat>] <file>");
      expect(stdout).toMatch(/--wait\s+Wait for the transfer to finish first/);
      expect(stdout).toMatch(/--timeout <n>\s+Seconds --wait waits/);
    }
    const typing = await ghostly(["typing", "--help"]);
    expect(typing.stdout).toMatch(/--for <n>/);
    const daemon = await ghostly(["help", "daemon"]);
    expect(daemon.stdout).toContain("daemon restart");
    // `daemon` itself first, with its own options, then the commands under it: its --timeout was shown nowhere.
    for (const args of [["help", "daemon"], ["daemon", "--help"]]) {
      const { stdout } = await ghostly(args);
      expect(stdout, args.join(" ")).toMatch(/^Usage: ghostly daemon \[--detach\] \[--timeout s\]\n/);
      expect(stdout, args.join(" ")).toMatch(/--timeout <n>\s+Seconds it waits for a command that holds the profile, and --detach for it to start/);
      expect(stdout, args.join(" ")).toContain("ghostly daemon: 3 more commands (ghostly help daemon <command> for one)");
      expect(stdout.indexOf("--detach for it to start"), args.join(" ")).toBeLessThan(stdout.indexOf("daemon status"));
    }
    // One command in a group is "1 command".
    expect((await ghostly(["help", "store"])).stdout).not.toContain("1 commands");
    const send = await ghostly(["send", "bob", "hi", "--help"]);
    expect(send.stdout).toContain("Usage: ghostly send <chat>");
    // Next to the text: what `--` does to the options after it.
    expect(send.stdout).toContain("everything after it is the text, options included");
    expect((await ghostly(["help", "group", "send"])).stdout).toContain("Put options before --.");
    expect(daemon.stdout).not.toContain("Put options before --.");
    // A refusal and a default the README gave and the help did not.
    expect((await ghostly(["help", "file", "accept"])).stdout).toContain("refused when it does not fit in the room left on this device, and it keeps waiting");
    // What `paid: false` means: before, neither the help nor the README said.
    expect((await ghostly(["help", "pay"])).stdout.replace(/\s+/g, " ")).toContain("paid false: not settled yet (pending at the mint or the card's source, or its answer lost); it settles by itself, is never paid twice");
    expect((await ghostly(["help", "identity", "add"])).stdout).toMatch(/--timeout <n>\s+Seconds to wait for an approval \(default 300, 5 to 3600; Pubky at most 300\)/);
  });

  // An app that asks for chat and internet serves with --grant chat alone: not every permission asked needs a --grant.
  it("app serve's help names the two permissions --grant gives, and the two it never gives", async () => {
    for (const args of [["help", "app", "serve"], ["app", "serve", "--help"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toContain("of what the app asks, chat and name each need their --grant; internet and files are never granted here (no app's page runs on the CLI)");
      expect(stdout, args.join(" ")).not.toContain("each permission the app asks needs its --grant");
    }
  });

  // --days said neither its default nor its range; only a refusal told the most.
  it("gives identity add's --days default and range, as each provider has them", async () => {
    const { IDENTITY_PROVIDERS } = await import("@ghostly/browser/proofs/registry");
    const line = (await ghostly(["help", "identity", "add"])).stdout.split("\n").find((l) => l.includes("--days <n>")) ?? "";
    expect(line).toMatch(/--days <n>\s+Days the proof holds \(default 90, 1 to 365; oidc default 7, at most 14\)$/);
    for (const { id, validity: { defaultDays, maxDays } } of IDENTITY_PROVIDERS) {
      if (defaultDays !== 90 || maxDays !== 365) expect(line, id).toContain(`${id} default ${defaultDays}, at most ${maxDays}`);
    }
  });

  it("an unknown command is a usage error; plain help is the whole list", async () => {
    const unknown = await ghostly(["help", "frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.json).toMatchObject({ error: { code: "usage" } });
    expect((await ghostly(["frobnicate", "--help"])).code).toBe(2);
    const whole = await ghostly(["help"]);
    expect(whole.stdout).toContain("Usage: ghostly <command>");
    // Its last line sends the reader somewhere an npm install has: the docs page and the README beside this CLI.
    expect(whole.stdout.trimEnd().split("\n").pop()).toContain("https://ghostly.tools/cli");
    expect(whole.stdout).not.toContain("packages/cli/");
  });

  // agents#1606: `group send`/`group edit`, `identity add` and `call pipe` sat after the whole table, far from their own.
  it("keeps each word's commands together in the whole list", async () => {
    const lines = (await ghostly(["help"], { env: { GHOSTLY_HOME: home("help-order") } })).stdout.split("\n");
    const commands = lines.filter((line) => /^ {2}[a-z]/.test(line)).map((line) => line.trim().split(/\s+/).slice(0, 2));
    for (const word of ["group", "identity", "call"]) {
      const at = commands.flatMap(([first, second], i) => (first === word && /^[a-z]/.test(second ?? "") ? [i] : []));
      expect(at.length, word).toBeGreaterThan(3);
      expect(at.at(-1)! - at[0], `${word}: ${at.join(" ")}`).toBe(at.length - 1);
    }
    for (const usage of ["group send", "group edit", "identity add", "call pipe"]) expect(commands.some(([a, b]) => `${a} ${b}` === usage), usage).toBe(true);
  });

  it("a group's first word alone, or with a word it does not take, names the group's commands", async () => {
    const alone = await ghostly(["chat"]);
    expect(alone.code).toBe(2);
    expect(alone.json).toMatchObject({ error: { code: "usage" } });
    const message = (alone.json.error as { message: string }).message;
    expect(message).toMatch(/^ghostly chat takes a command: .*\blist\b.*\bwait\b.* \(ghostly help chat\)$/);
    expect(message).not.toMatch(/\bsend\b|\bgroup\b/);
    const wrong = await ghostly(["wallet", "frob"]);
    expect(wrong.code).toBe(2);
    expect((wrong.json.error as { message: string }).message).toMatch(/^Unknown command: wallet frob: ghostly wallet takes .*\bfaucet\b.* \(ghostly help wallet\)$/);
    expect((await ghostly(["frobnicate"])).json).toMatchObject({ error: { code: "usage", message: "Unknown command: frobnicate (ghostly help)" } });
    expect((await ghostly(["help", "listen"])).stdout).toContain("[--print]");
  });

  it("profile and settings name their commands as every group does, and help for a word a group does not take is unknown", async () => {
    // `profile frob` said "ghostly profile create|list|use|show|set|picture|backup|restore", `settings frob` "ghostly
    // settings get | settings set <key> <json-value>"; `help chat histroy` printed the chat group's list with exit 0.
    const profile = "create, list, use, show, set, backup, restore or picture";
    const dir = home("groups-globals");
    for (const [args, message] of [
      [["profile"], `ghostly profile takes a command: ${profile} (ghostly help profile)`],
      // A global option with no command after the group: `--home` and `-p` were read as the command, "Unknown command:
      // profile --home" and "Unknown command: settings -p" (a table group like `wallet` named its commands).
      [["--home", dir, "profile"], `ghostly profile takes a command: ${profile} (ghostly help profile)`],
      [["profile", "-p", "bot"], `ghostly profile takes a command: ${profile} (ghostly help profile)`],
      [["--home", dir, "settings"], "ghostly settings takes a command: get or set (ghostly help settings)"],
      [["settings", "-p", "bot"], "ghostly settings takes a command: get or set (ghostly help settings)"],
      [["profile", "frob"], `Unknown command: profile frob: ghostly profile takes ${profile} (ghostly help profile)`],
      [["settings"], "ghostly settings takes a command: get or set (ghostly help settings)"],
      [["settings", "frob"], "Unknown command: settings frob: ghostly settings takes get or set (ghostly help settings)"],
      [["daemon", "frob"], "Unknown command: daemon frob: ghostly daemon takes status, stop or restart (ghostly help daemon)"],
      [["help", "profile", "frob"], `Unknown command: profile frob: ghostly profile takes ${profile} (ghostly help profile)`],
      [["help", "x401", "key", "frob"], "Unknown command: x401 key frob: ghostly x401 key takes new (ghostly help x401 key)"],
      // `status` and `daemon` are commands and groups: `help status frob` answered status's help with exit 0.
      [["status", "frob"], "Unknown command: status frob: ghostly status takes clear, set or show (ghostly help status)"],
      [["help", "status", "frob"], "Unknown command: status frob: ghostly status takes clear, set or show (ghostly help status)"],
      [["help", "daemon", "frob"], "Unknown command: daemon frob: ghostly daemon takes status, stop or restart (ghostly help daemon)"],
      [["wallet", "frob", "--help"], expect.stringMatching(/^Unknown command: wallet frob: ghostly wallet takes .*\bfaucet\b.* \(ghostly help wallet\)$/)],
    ] as const) {
      const result = await ghostly([...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
    }
    const chat = await ghostly(["help", "chat", "histroy"]);
    expect(chat.code).toBe(2);
    expect((chat.json.error as { message: string }).message).toBe("Unknown command: chat histroy (did you mean chat history? ghostly help chat history)");
  });

  it("a typo in a command or an option names what was meant, the command and its help", async () => {
    // Before: "Unknown command: sned hi (ghostly help)" (the text read as a command word), "Unknown option --wiat" (no
    // command, no help), and "put -- before text" from commands that take no text.
    const dir = home("typos");
    for (const [args, message] of [
      [["sned", "hi"], "Unknown command: sned (did you mean send? ghostly help send)"],
      [["chta", "list"], "Unknown command: chta list (did you mean chat list? ghostly help chat list)"],
      [["grup", "list"], "Unknown command: grup list (did you mean group list? ghostly help group list)"],
      [["chat", "lst"], "Unknown command: chat lst (did you mean chat list? ghostly help chat list)"],
      [["help", "sned"], "Unknown command: sned (did you mean send? ghostly help send)"],
      // Before: "Too many arguments: ghostly status", as if `status` took a word.
      [["status", "shwo"], "Unknown command: status shwo (did you mean status show? ghostly help status show)"],
      [["status", "sett", "hi"], "Unknown command: status sett (did you mean status set? ghostly help status set)"],
      [["send", "ecp", "hi", "--wiat", "sent"], "Unknown option --wiat for ghostly send (did you mean --wait? ghostly help send)"],
      [["chat", "history", "ecp", "--limt", "5"], "Unknown option --limt for ghostly chat history (did you mean --limit? ghostly help chat history)"],
      [["chat", "list", "--show-secrets"], "Unknown option --show-secrets for ghostly chat list (did you mean --show-secret? ghostly help chat list)"],
      [["send", "bob", "-1", "degrees"], "Unknown option -1 for ghostly send (put -- before text that starts with a dash; ghostly help send)"],
      [["chat", "rename", "bob", "-x"], "Unknown option -x for ghostly chat rename (put -- before text that starts with a dash; ghostly help chat rename)"],
      [["version", "-x"], "Unknown option -x for ghostly version (ghostly help version)"],
      [["status", "-x"], "Unknown option -x for ghostly status (ghostly help status)"],
      [["chat", "list", "-x"], "Unknown option -x for ghostly chat list (ghostly help chat list)"],
      [["profile", "list", "-x"], "Unknown option -x for ghostly profile list (ghostly help profile list)"],
      [["daemon", "status", "-x"], "Unknown option -x for ghostly daemon status (ghostly help daemon status)"],
    ] as const) {
      const result = await ghostly(["--home", dir, ...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
    }
    expect(existsSync(join(dir, "profiles"))).toBe(false);
  });

  it("the app's word for a message action names the command that does it here", async () => {
    // Before: "Unknown command: unpin (ghostly help)", and `unreact` "did you mean react?", which adds a reaction.
    const dir = home("app-words");
    for (const [args, message] of [
      [["reply", "bob", "m1", "hi"], "Unknown command: reply (ghostly send <chat> --reply <message>; ghostly help send)"],
      [["unpin", "bob"], "Unknown command: unpin (ghostly pin <chat> --remove; ghostly help pin)"],
      [["unreact", "bob", "m1"], "Unknown command: unreact (ghostly react <chat> <message> --remove; ghostly help react)"],
      [["delete", "bob", "m1"], "Unknown command: delete (ghostly message delete <chat> <message>; ghostly help message delete)"],
      [["history", "bob"], "Unknown command: history (ghostly chat history <chat>; ghostly help chat history)"],
      [["message", "edit", "bob", "m1", "x"], "Unknown command: message edit (ghostly edit <chat> <message>; ghostly help edit)"],
      [["message", "react", "bob", "m1", "👍"], "Unknown command: message react (ghostly react <chat> <message> <emoji>; ghostly help react)"],
      [["message", "pin", "bob", "m1"], "Unknown command: message pin (ghostly pin <chat> <message>; ghostly help pin)"],
      [["message", "forward", "bob", "m1"], "Unknown command: message forward (ghostly forward <chat> <message> --to <chat>; ghostly help forward)"],
      [["help", "unpin"], "Unknown command: unpin (ghostly pin <chat> --remove; ghostly help pin)"],
      // Before: `group pin`, `group unpin` and `group members` answered only the group's own list.
      [["group", "pin", "Tea", "m1"], "Unknown command: group pin (ghostly pin <group> <message>; ghostly help pin)"],
      [["group", "unpin", "Tea"], "Unknown command: group unpin (ghostly pin <group> --remove; ghostly help pin)"],
      [["group", "members", "Tea"], "Unknown command: group members (ghostly group show <group>; ghostly help group show)"],
      [["help", "group", "members"], "Unknown command: group members (ghostly group show <group>; ghostly help group show)"],
      // Before: `chat send` (as `group send`) listed chat's commands, none of which sends; `group delete` and `group
      // file` listed group's.
      [["chat", "send", "bob", "hi"], "Unknown command: chat send (ghostly send <chat> [text...]; ghostly help send)"],
      [["chat", "edit", "bob", "m1", "x"], "Unknown command: chat edit (ghostly edit <chat> <message>; ghostly help edit)"],
      [["chat", "react", "bob", "m1", "👍"], "Unknown command: chat react (ghostly react <chat> <message> <emoji>; ghostly help react)"],
      [["chat", "typing", "bob"], "Unknown command: chat typing (ghostly typing <chat>; ghostly help typing)"],
      [["chat", "pin", "bob", "m1"], "Unknown command: chat pin (ghostly pin <chat> <message>; ghostly help pin)"],
      [["chat", "forward", "bob", "m1"], "Unknown command: chat forward (ghostly forward <chat> <message> --to <chat>; ghostly help forward)"],
      [["chat", "file", "bob", "a.txt"], "Unknown command: chat file (ghostly file send <chat> <path>; ghostly help file send)"],
      [["chat", "delete", "bob"], "Unknown command: chat delete (ghostly chat remove <chat> --yes; ghostly help chat remove)"],
      [["group", "delete", "Tea"], "Unknown command: group delete (ghostly group forget <group> --yes; ghostly help group forget)"],
      [["group", "file", "Tea", "a.txt"], "Unknown command: group file (ghostly file send <group> <path>; ghostly help file send)"],
      // Before: each listed chat's or group's commands, though `unpin`, `reply` and `group unpin` already named theirs.
      [["chat", "unpin", "bob"], "Unknown command: chat unpin (ghostly pin <chat> --remove; ghostly help pin)"],
      [["chat", "reply", "bob", "m1", "hi"], "Unknown command: chat reply (ghostly send <chat> --reply <message>; ghostly help send)"],
      [["group", "forward", "Tea", "m1"], "Unknown command: group forward (ghostly forward <group> <message> --to <chat|group>; ghostly help forward)"],
      [["group", "reply", "Tea", "m1", "hi"], "Unknown command: group reply (ghostly group send <group> --reply <message>; ghostly help group send)"],
      [["search", "hi"], "Unknown command: search (the CLI has no search yet: ghostly chat history <chat> --limit n | jq …; ghostly help chat history)"],
      [["chat", "search", "bob", "hi"], "Unknown command: chat search (the CLI has no search yet: ghostly chat history <chat> --limit n | jq …; ghostly help chat history)"],
    ] as const) {
      const result = await ghostly(["--home", dir, ...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
    }
    expect(existsSync(join(dir, "profiles"))).toBe(false);
    // Each pointer follows a rename: the command it names has help, and every option it names is one of that command's.
    for (const pointer of Object.values(APP_WORDS)) {
      const words = pointer.split(" ").filter((word) => /^[a-z]/.test(word));
      const { code, stdout } = await ghostly(["help", ...words]);
      expect(code, pointer).toBe(0);
      expect(stdout, pointer).toContain(`Usage: ghostly ${words.join(" ")} `);
      for (const option of pointer.match(/--[a-z-]+/g) ?? []) expect(stdout, `${pointer}: ${option}`).toMatch(new RegExp(`\\n\\s+${option}\\b`));
    }
  });

  it("a mistyped global option before the command is an unknown option, as after it, not a command", async () => {
    // Before: "Unknown command: --porfile (ghostly help)", where `status --profle x` named --profile.
    const dir = home("global-typos");
    for (const [args, message] of [
      [["--porfile", "bot", "send", "alice", "hi"], "Unknown option --porfile (did you mean --profile? ghostly help)"],
      [["--porfile=bot", "status"], "Unknown option --porfile (did you mean --profile? ghostly help)"],
      [["--hme", "/tmp", "status"], "Unknown option --hme (did you mean --home? ghostly help)"],
      [["-x", "status"], "Unknown option -x (ghostly help)"],
      [["--pretty", "--bogus", "status"], "Unknown option --bogus (ghostly help)"],
      [["-", "status"], "Unknown command: - (ghostly help)"],
    ] as const) {
      const result = await ghostly(["--home", dir, ...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
    }
    expect(existsSync(join(dir, "profiles"))).toBe(false);
  });

  it("--help=false is the command, and a global boolean's --no- form may come before the command", async () => {
    // `--no-pretty status` was "Unknown command: --no-pretty status"; `--help=true` ran the command (a `chat remove --yes` too).
    for (const args of [["--no-pretty", "version"], ["version", "--help=false"]]) {
      const { code, stdout, json } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(json, args.join(" ")).toHaveProperty("version");
      expect(stdout.trim().split("\n")).toHaveLength(1);
    }
  });

  it("an option's value that reads -h or --help is the value, not a help request", async () => {
    // `profile set --name --help` printed profile set's help with exit 0 and changed nothing; `edit … --text "$NEW"` with
    // a text of "-h" did the same: a bot read exit 0 as done.
    const dir = home("help-as-value");
    expect(ok(await ghostly(["--home", dir, "profile", "create", "bot", "--name", "-h"]))).toMatchObject({ created: "bot", profile: { name: "-h" } });
    expect(ok(await ghostly(["--home", dir, "-p", "bot", "profile", "set", "--name", "--help"]))).toMatchObject({ profile: "bot", name: "--help" });
    // The parser's own reading of the line: `--reply -h` names a message, so the chat is looked for.
    for (const args of [["send", "bob", "hi", "--reply", "-h"], ["edit", "bob", "m1", "--text", "--help"]]) {
      const result = await ghostly(["--home", dir, "-p", "bot", ...args]);
      expect(error(result, "not_found", 3).message, args.join(" ")).toContain('No chat "bob"');
    }
    // A boolean before it, or a value given with `=`, leaves a later --help a help request.
    for (const args of [["send", "bob", "--force", "--help"], ["send", "bob", "--wait=sent", "-h"], ["daemon", "--timeout", "5", "--help"]]) {
      const result = await ghostly(["--home", dir, ...args]);
      expect(result.code, args.join(" ")).toBe(0);
      expect(result.stdout, args.join(" ")).toMatch(/^Usage: ghostly /);
    }
  });

  it("a word every object has (constructor, toString) is no command: unknown, and no profile is opened for it", async () => {
    // The commands are looked up in a table, where `constructor` was found too: `ghostly constructor` said
    // "ghostly undefined", and `ghostly constructor bob hi` opened the profile to answer "No method undefined" (exit 3).
    const dir = home("own-names");
    for (const args of [["constructor"], ["constructor", "bob", "hi"], ["toString", "bob"], ["__proto__", "bob", "hi"]]) {
      const result = await ghostly(["--home", dir, ...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toMatchObject({ error: { code: "usage", message: `Unknown command: ${args[0]} (ghostly help)` } });
    }
    expect(existsSync(join(dir, "profiles"))).toBe(false);
  });

  it("a line of only global options names no command: it is the help, not an unknown command", async () => {
    for (const args of [["--pretty"], ["--no-pretty"], ["-p", "bot"], ["--profile", "bot"], ["--profile=bot", "--pretty"], ["--home", "/h"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toContain("Usage: ghostly <command>");
    }
  });

  it("help help is help's own usage, not an unknown command", async () => {
    for (const args of [["help", "help"], ["help", "help", "--pretty"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toMatch(/^Usage: ghostly help \[<command>\.\.\.\]\n\n {2}Help for every command/);
    }
  });

  it("help keeps its topic when a global option comes between them", async () => {
    // `help -p ana chat` printed the whole command list, as `help chat -p ana` did not.
    for (const args of [["help", "-p", "ana", "chat"], ["help", "--profile=ana", "chat"], ["help", "--pretty", "chat"], ["help", "--no-pretty", "--home", "/h", "chat"], ["help", "chat", "-p", "ana"], ["-p", "ana", "help", "chat"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toContain("ghostly chat:");
      expect(stdout, args.join(" ")).not.toContain("file accept");
    }
    const one = await ghostly(["help", "-p", "ana", "file", "--pretty", "save"]);
    expect(one.stdout).toContain("Usage: ghostly file save [<chat>] <file>");
  });

  it("help refuses a global option with no value and an unknown option, as every command does", async () => {
    // `help -p` and `help --jsn chat` printed the whole command list with exit 0.
    const unknown = (option: string, near?: string) => `Unknown option ${option} for ghostly help (${near ? `did you mean ${near}? ` : ""}ghostly help help)`;
    for (const [args, message] of [
      [["help", "-p"], "--profile needs a value"],
      [["help", "--profile"], "--profile needs a value"],
      [["help", "--home"], "--home needs a value"],
      [["help", "chat", "-p"], "--profile needs a value"],
      [["help", "--pretty", "chat", "--home"], "--home needs a value"],
      [["help", "-x"], unknown("-x")],
      [["help", "-x", "chat"], unknown("-x")],
      [["help", "--json", "chat"], unknown("--json")],
      [["help", "--jsn", "chat"], unknown("--jsn")],
      [["help", "-q", "chat"], unknown("-q")],
      [["help", "--porfile", "bot", "chat"], unknown("--porfile", "--profile")],
      [["help", "chat", "--prety"], unknown("--prety", "--pretty")],
      [["help", "send", "--wiat"], unknown("--wiat", "--wait")],
      [["help", "send", "--reply", "m", "-p"], "--profile needs a value"],
      [["help", "send", "--home=x", "--wiat"], unknown("--wiat", "--wait")],
      [["help", "--wait", "send"], unknown("--wait")],
      [["help", "--pretty=yes"], "--pretty takes no value"],
    ] as const) {
      const result = await ghostly([...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
      expect(result.stdout, args.join(" ")).not.toContain("Usage: ghostly");
    }
    // The global options, and the topic's own after it (`help send --wait`, as `send --wait --help`), still go with it.
    for (const [args, usage] of [
      [["help", "--profile=ana"], "Usage: ghostly <command>"],
      [["help", "-h", "chat"], "ghostly chat:"],
      [["help", "chat", "--help"], "ghostly chat:"],
      [["help", "send", "--wait"], "Usage: ghostly send "],
      [["help", "send", "--wait", "sent", "-p", "ana"], "Usage: ghostly send "],
      // An own option's value is taken as is, even when it starts with `-`, as on `send --reply -p --help`.
      [["help", "send", "--reply", "-p"], "Usage: ghostly send "],
      [["help", "send", "--reply", "-x"], "Usage: ghostly send "],
      [["help", "send", "--reply", "--home"], "Usage: ghostly send "],
      // So is a global option's, as on `send -p --wait --help`: the profile is named `--wait`.
      [["help", "send", "-p", "--wait"], "Usage: ghostly send "],
      [["help", "send", "-p", "--reply", "m"], "Usage: ghostly send "],
      [["help", "-p", "--wait", "send"], "Usage: ghostly send "],
      [["help", "--home", "--reply", "send"], "Usage: ghostly send "],
      [["help", "chat", "history", "--limit", "5"], "Usage: ghostly chat history "],
      [["help", "--", "-x"], "Usage: ghostly <command>"],
    ] as const) {
      const { code, stdout } = await ghostly([...args]);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toContain(usage);
    }
  });

  it("help takes the options of every row of its topic, and refuses an empty global value as the command does", async () => {
    // `engine --list [--verbose]` is a row of its own: `help engine --list --verbose` blamed --list, the flag engine's
    // help names, where `engine --list --verbose --help` answered the help.
    for (const args of [["help", "engine", "--list"], ["help", "engine", "--list", "--verbose"], ["help", "engine", "--verbose"], ["help", "engine", "--yes"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toContain("Usage: ghostly engine --list [--verbose]");
    }
    // `--profile="$P"` with P unset: the command refuses it, and help answered the help with exit 0.
    for (const [args, message] of [
      [["chat", "list", "--profile="], "--profile needs a profile name"],
      [["help", "chat", "list", "--profile="], "--profile needs a profile name"],
      [["help", "chat", "list", "-p", ""], "--profile needs a profile name"],
      [["chat", "list", "--home="], "--home needs a folder"],
      [["help", "chat", "list", "--home="], "--home needs a folder"],
      [["help", "--home=", "chat"], "--home needs a folder"],
    ] as const) {
      const result = await ghostly([...args], { env: { GHOSTLY_HOME: home("help-empty-global") } });
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
    }
  });

  it("version --pretty is indented, as every command's answer is", async () => {
    for (const args of [["version", "--pretty"], ["--pretty", "version"], ["--version", "--pretty"], ["--pretty", "--version"]]) {
      const { code, stdout } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(stdout, args.join(" ")).toMatch(/^\{\n {2}"version": "[^"]+"\n\}\n$/);
    }
    expect((await ghostly(["version"])).stdout).toMatch(/^\{"version":"[^"]+"\}\n$/);
  });

  it("version refuses a stray word or an unknown option, as every command does", async () => {
    // `version --json` (a typo) answered 0 with the version, as `version now foo` did.
    for (const [args, message] of [
      [["version", "now", "foo"], "Too many arguments: ghostly version"],
      [["--version", "extra"], "Too many arguments: ghostly version"],
      [["version", "--nope"], "Unknown option --nope for ghostly version (ghostly help version)"],
      [["--version", "--json"], "Unknown option --json for ghostly version (ghostly help version)"],
    ] as const) {
      const result = await ghostly([...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message } });
    }
    // Global options still go with it.
    for (const args of [["version", "-p", "bot"], ["--home", "/h", "--version"]]) {
      const { code, json } = await ghostly(args);
      expect(code, args.join(" ")).toBe(0);
      expect(json, args.join(" ")).toHaveProperty("version");
    }
  });

  it("a global option that takes a value, given none, says so as a command's option does", async () => {
    for (const [args, name] of [[["-p"], "profile"], [["--profile"], "profile"], [["--home"], "home"], [["--pretty", "-p"], "profile"], [["send", "-p"], "profile"]] as const) {
      const result = await ghostly([...args]);
      expect(result.code, args.join(" ")).toBe(2);
      expect(result.json, args.join(" ")).toEqual({ error: { code: "usage", message: `--${name} needs a value` } });
    }
  });

  it("the version is in the help, and help version answers it", async () => {
    expect((await ghostly(["help"])).stdout).toMatch(/^ {2}version\s.*--version/m);
    const one = await ghostly(["help", "version"]);
    expect(one.code).toBe(0);
    expect(one.stdout).toContain("Usage: ghostly version");
    expect((await ghostly(["version"])).json).toHaveProperty("version");
    expect(JSON.parse((await ghostly(["--pretty", "--version"])).stdout)).toHaveProperty("version");
  });

  // At a fixed 58-column usage, 170 of the 195 lines of `ghostly help` passed 80 columns: every summary broke mid-word.
  it("is laid out to the terminal's width, and piped keeps each row on one line", async () => {
    const at = (columns: number, args: string[]) => ghostly(args, { env: { COLUMNS: String(columns) } }).then((r) => r.stdout);
    const flat = (text: string) => text.replace(/\s+/g, " ");
    for (const args of [["help"], ["help", "chat"], ["send", "--help"], ["help", "identity", "add"], ["help", "help"]]) {
      const text = await at(80, args);
      expect(text.split("\n").filter((line) => line.length > 80), args.join(" ")).toEqual([]);
    }
    const narrow = await at(80, ["help"]);
    // Under 100 columns or so, a summary goes under its usage, 4 in, and wraps between words there.
    expect(narrow).toMatch(/^ {2}profile list\n {4}Profiles, and which one is current$/m);
    expect(narrow).toMatch(/^ {2}chat history <chat> .*\n {6}\S.*\n {4}Messages, oldest first/m);
    expect(flat(narrow)).toContain("Make a profile (its own keys, chats and wallets)");
    expect(flat(narrow)).toContain("Exit codes: 0 done, 1 failed, 2 usage, 3 not found");
    const options = await at(80, ["send", "--help"]);
    expect(options).toMatch(/^ {2}--reply <value> +\S/m);
    const wide = await at(160, ["help"]);
    expect(wide.split("\n").filter((line) => line.length > 160)).toEqual([]);
    expect(wide).toMatch(/^ {2}profile list {2,}Profiles, and which one is current$/m);
    // Piped, as grep reads it: no wrapping.
    const piped = (await ghostly(["help"], { env: { COLUMNS: "" } })).stdout;
    expect(piped).toMatch(/^ {2}settings set <key> <json-value> \[--force\] {2,}Change one: relays, .* a TURN password stays out of ps; pipe it, a terminal is refused$/m);
    expect(piped).toMatch(/^ {2}identity add <provider> \[subject\] .* \[--timeout s\]$/m);
  });

  // `group join`'s help said nothing of its one-shot wait: a script or a piped run waited a silent minute.
  it("a join that waits without a daemon says so in its help, as long as it waits", async () => {
    for (const [words, wait] of [[["invite", "join"], "without a daemon it waits up to 60 s for the inviter"], [["group", "join"], "without a daemon it waits up to 60 s to be let in"]] as const) {
      const { code, stdout } = await ghostly(["help", ...words], { env: { COLUMNS: "" } });
      expect(code, words.join(" ")).toBe(0);
      expect(stdout, words.join(" ")).toContain(wait);
    }
  });

  it("bare ghostly in a new Ghostly folder starts with the first steps", async () => {
    const dir = home("first-steps");
    const first = await ghostly(["--home", dir]);
    expect(first.code).toBe(0);
    expect(first.stdout).toMatch(/^First steps:\n {2}\$ ghostly invite create/m);
    expect(first.stdout).toContain("$ ghostly daemon --detach");
    // The join pipes the invite in: `invite join -` typed at a terminal is refused, the secret kept off a TTY.
    expect(first.stdout).toContain(`$ printf '%s' "$INVITE" | ghostly invite join `);
    expect(first.stdout).not.toContain("invite join -");
    // Each step's words start in one column, as the list's do.
    const steps = first.stdout.split("\n").filter((line) => line.startsWith("  $ "));
    expect(steps).toHaveLength(4);
    expect(new Set(steps.map((line) => /^.*? {3,}(?=\S)/.exec(line)?.[0].length))).toEqual(new Set([steps[0].length - "make an invite for a contact".length]));
    expect(first.stdout).toContain("Usage: ghostly <command>");
    expect((await ghostly(["help", "--home", dir])).stdout).not.toContain("First steps");
    expect((await ghostly(["--home", dir, "profile", "create", "bot"])).code).toBe(0);
    expect((await ghostly(["--home", dir])).stdout).not.toContain("First steps");
  });

  it("shows an option only in the form the command takes, its text apart from it however long it is", async () => {
    const backup = (await ghostly(["help", "profile", "backup"])).stdout;
    // The command refuses a passphrase on the line: only --no-passphrase works.
    expect(backup).toMatch(/^ {2}--no-passphrase\s+Do not encrypt/m);
    expect(backup).not.toMatch(/^ {2}--passphrase\s/m);
    for (const words of [["profile", "backup"], ["profile", "restore"]]) {
      const { stdout } = await ghostly(["help", ...words]);
      expect(stdout, words.join(" ")).toMatch(/--passphrase-file <value> {2,}The passphrase/);
    }
  });

  // `profile create`, `profile set` and `settings set` took and listed --force under Options, but their usage lines
  // (also the rows of `ghostly help` and their usage errors) left it out: a bot that reads the list never learnt of it.
  it("the usage line of a command with its own flow names every option its help lists", () => {
    for (const [usage, , options] of SPECIAL) {
      const shown = Object.entries(options ?? {}).filter(([, o]) => o.description).map(([name, o]) => `--${o.negatedOnly ? "no-" : ""}${name}`);
      expect(shown.filter((flag) => !new RegExp(`${flag}(?![a-z0-9-])`).test(usage)), usage).toEqual([]);
    }
  });
});
