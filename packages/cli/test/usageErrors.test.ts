import { describe, expect, it } from "vitest";
import { error, ghostly, home } from "./support/cli";
// covers: headless.cli

const APP_SEND = "app send <chat> <ref|name> <json|->";
const CHAT_VERIFY = "chat verify <chat> --code <code>";
const FORWARD = "forward <chat|group> <message>... --to <chat|group>... [--force] [--wait none|sent] [--timeout s]";
const PROFILE_PICTURE = "profile picture <jpeg> | --clear";
const GROUP_PICTURE = "group picture <group> <jpeg> | --clear";
const CREATE = "profile create <name> [--use] [--name <shown name>] [--force]";
const USE = "profile use <name>";
const SET = "profile set [--name <name>] [--share-profile | --no-share-profile] [--force]";
const BACKUP = "profile backup --out <file> [--passphrase-file f | --no-passphrase] [--light]";
const RESTORE = "profile restore <file> <new profile> [--passphrase-file f] [--use] [--copy]";
const ENGINE = "engine <method> [json-params | -] [--confirm-real] [--show-secret] [--yes] [--force]";
const SETTINGS = "settings set <key> <json-value> [--force]";
const IDENTITY = "identity add <provider> [subject] [--signer id] [--field name=value]... [--stdin] [--days n] [--timeout s]";
const AUTO = "call auto [on|off] [--from <chat>]... [--rate 48000]";
const REVOKE = "app revoke <dir> --key <file> (--digest <digest>... | --up-to <sequence>) [--reason <text>] [--bundle <file>] [--force]";
const EDIT = "edit <chat> <message> [text... | --text <text> | --stdin] [--force] [--wait none|confirmed] [--timeout s]";
const GROUP_SEND = "group send <group> [text...] [--mention <member>]... [--reply <message>] [--button id:Label]... [--style id=primary|neutral|danger]... [--once] [--id id] [--stdin] [--force] [--wait none|sent] [--timeout s]";
const PIN = "pin <chat|group> <message> | --remove [--wait none|confirmed|sent] [--timeout s]";
const GROUP_CALL = "group call <group> --sfu <https origin> [--e2ee | --no-e2ee] | --e2ee | --no-e2ee | --clear [--show-secret]";
const ESCROW_JOIN = "escrow join <escrow> --chat <chat|group> --role <buyer|seller|arbitrator> [--payout-address <addr>] [--allow-shared-address] [--esplora <url>]";
const MARKET_POST = "escrow market post <chat|group> --type <arbitrator|offer|request> --title <text> [--id <id>] [--summary <text>] [--description <text>] [--stdin] [--price-sats n] [--force]";
const PROPOSE = "escrow propose <group> <sats> --title <text> [--id <id>] [--network mutinynet|signet|testnet4|testnet|regtest|bitcoin] [--collateral-type taproot-v0|taproot-csv-v1] [--seller-bond <sats>] [--min-confirmations n] [--timelock-blocks n] [--deadline-at ms] [--terms <text>] [--terms-file <path>] [--terms-hash <hex>] [--terms-file-id <id>] [--stdin] [--role buyer] [--seller <peer>] [--arbitrator <peer>] [--payout-address <addr>] [--allow-shared-address] [--esplora <url>] [--force]";

/**
 * A usage error says what is wrong, then the command's whole usage line, as `ghostly help <command>` shows it. These
 * printed the line alone (`profile create` for two names too), and some of the lines had lost options.
 */
describe("a usage error", { timeout: 120_000 }, () => {
  const cases: [args: string[], reason: string, usage: string, command: string[]][] = [
    // Each of these printed a hand-written copy of its usage line (app send's own one behind the positional check).
    [["app", "send", "bob", "chess"], "Missing <json|->", APP_SEND, ["app", "send"]],
    [["chat", "verify", "bob"], "--code is needed", CHAT_VERIFY, ["chat", "verify"]],
    [["forward", "bob", "m1"], "Missing --to", FORWARD, ["forward"]],
    [["profile", "picture"], "Missing <jpeg>", PROFILE_PICTURE, ["profile", "picture"]],
    [["group", "picture", "team"], "Missing <jpeg>", GROUP_PICTURE, ["group", "picture"]],
    [["profile", "create"], "Missing <name>", CREATE, ["profile", "create"]],
    [["profile", "create", "two", "names"], "Too many arguments", CREATE, ["profile", "create"]],
    [["profile", "use"], "Missing <name>", USE, ["profile", "use"]],
    [["profile", "set"], "Nothing to change", SET, ["profile", "set"]],
    [["profile", "backup"], "Missing --out", BACKUP, ["profile", "backup"]],
    [["profile", "restore"], "Missing <file>", RESTORE, ["profile", "restore"]],
    [["profile", "restore", "file"], "Missing <new profile>", RESTORE, ["profile", "restore"]],
    [["engine"], "Missing <method>", ENGINE, ["engine"]],
    [["engine", "getState", "{}", "extra"], "Too many arguments", ENGINE, ["engine"]],
    [["settings", "set"], "Missing <key>", SETTINGS, ["settings", "set"]],
    [["settings", "set", "online"], "Missing <json-value>", SETTINGS, ["settings", "set"]],
    [["settings", "set", "online", "true", "extra"], "Too many arguments", SETTINGS, ["settings", "set"]],
    [["identity", "add"], "Missing <provider>", IDENTITY, ["identity", "add"]],
    [["call", "auto", "maybe"], "call auto takes on or off, not \"maybe\"", AUTO, ["call", "auto"]],
    [["app", "revoke", "dir"], "--key <file> is needed", REVOKE, ["app", "revoke"]],
    [["app", "revoke", "dir", "--key", "k"], "Give --digest (again for each) or --up-to, one of the two", REVOKE, ["app", "revoke"]],
    [["edit"], "Missing <chat>", EDIT, ["edit"]],
    [["edit", "bob"], "Missing <message>", EDIT, ["edit"]],
    [["group", "send"], "Missing <group>", GROUP_SEND, ["group", "send"]],
    // Checked by the command itself, not by its positionals: these printed a shorter line of their own, without the
    // options help gives (and `escrow propose` a `<chat|group>` its usage no longer takes).
    [["pin", "bob"], "Missing <message>", PIN, ["pin"]],
    [["pin", "bob", "one", "two"], "Too many arguments", PIN, ["pin"]],
    [["group", "call", "team"], "Missing --sfu, --e2ee, --no-e2ee or --clear", GROUP_CALL, ["group", "call"]],
    [["escrow", "join", "esc_1"], "Missing --chat", ESCROW_JOIN, ["escrow", "join"]],
    [["escrow", "join", "esc_1", "--chat", "bob"], "Missing --role", ESCROW_JOIN, ["escrow", "join"]],
    [["escrow", "market", "post", "bob"], "Missing --type", MARKET_POST, ["escrow", "market", "post"]],
    [["escrow", "market", "post", "bob", "--type", "offer"], "Missing --title", MARKET_POST, ["escrow", "market", "post"]],
    [["escrow", "propose", "team", "1000"], "Missing --title", PROPOSE, ["escrow", "propose"]],
  ];

  it.each(cases)("%j says what is wrong and the whole usage", async (args, reason, usage, command) => {
    const dir = home("usage-errors");
    expect(error(await ghostly(["--home", dir, ...args]), "usage", 2).message).toBe(`${reason}: ghostly ${usage}`);
    expect((await ghostly(["help", ...command])).stdout).toContain(`Usage: ghostly ${usage}\n`);
  });

  it("for an empty command name shows the empty name", async () => {
    for (const args of [[""], ["help", ""], ["", "--help"]]) {
      expect(error(await ghostly(args), "usage", 2).message, JSON.stringify(args)).toBe("Unknown command: \"\" (ghostly help)");
    }
  });
});
