import { describe, expect, it } from "vitest";
import { HOLD_MINUTES } from "../src/commands/shared";
import { HOLD_MAX_MINUTES } from "../src/holds";
import { ghostly, home } from "./support/cli";
// covers: headless.cli

/**
 * Number flags out of the API's range, on the commands with a flow of their own (send's text, listen, identity add): a usage error
 * that names the flag, before the profile opens. This home has no profile: anything past the check fails as no profile.
 */
describe("number flags out of range", () => {
  it("a send's --timeout, listen's --since and identity add's --days are usage errors before the profile opens", async () => {
    const dir = home("flag-ranges");
    const cases: [string[], string][] = [
      [["send", "bob", "hi", "--wait", "sent", "--timeout", "0"], "--timeout takes a number of seconds from 1 to 3600, not 0"],
      [["send", "bob", "hi", "--timeout", "3601"], "--timeout takes a number of seconds from 1 to 3600, not 3601"],
      [["edit", "bob", "me_w", "new", "--timeout", "-1"], "--timeout takes a number of seconds from 1 to 3600, not -1"],
      [["group", "send", "Crew", "hi", "--wait", "sent", "--timeout", "0"], "--timeout takes a number of seconds from 1 to 3600, not 0"],
      [["group", "edit", "Crew", "mekey:1:0", "new", "--timeout", "0"], "--timeout takes a number of seconds from 1 to 3600, not 0"],
      // It printed a made-up gap first, then the whole journal (with --webhook: "holding event -1 (events.gap)").
      [["listen", "--since", "-1"], "--since takes a seq from 0 up, not -1"],
      [["listen", "--since", "0.5", "--webhook", "http://127.0.0.1:5660/hook"], "--since takes a seq from 0 up, not 0.5"],
      // It answered "start ghostly daemon --detach first" here, and past that the API's or Node's words.
      [["service", "open", "bob", "web", "--port", "65536"], "--port takes a whole number from 0 to 65535, not 65536"],
      [["service", "open", "bob", "web", "--port", "-1"], "--port takes a whole number from 0 to 65535, not -1"],
      [["service", "open", "bob", "web", "--port", "1.5"], "--port takes a whole number from 0 to 65535, not 1.5"],
      // The API's words after the profile opened ("days must be a number from 1 to 365", exit 1), and for 1.5 the engine's.
      [["identity", "add", "ssh", "SHA256:x", "--days", "0"], "--days takes a whole number from 1 to 365, not 0"],
      [["identity", "add", "ssh", "SHA256:x", "--days", "99999"], "--days takes a whole number from 1 to 365, not 99999"],
      [["identity", "add", "ssh", "SHA256:x", "--days", "1.5"], "--days takes a whole number from 1 to 365, not 1.5"],
      [["identity", "add", "oidc", "--days", "15"], "--days takes a whole number from 1 to 14, not 15"],
      [["identity", "add", "nostr", "--timeout", "4"], "--timeout takes a number of seconds from 5 to 3600, not 4"],
      [["identity", "add", "nostr", "--timeout", "3601"], "--timeout takes a number of seconds from 5 to 3600, not 3601"],
    ];
    const seen = [];
    for (const [args] of cases) {
      const result = await ghostly(["--home", dir, ...args], { input: "" });
      seen.push({ args, code: result.code, json: result.json });
    }
    expect(seen).toMatchObject(cases.map(([args, message]) => ({ args, code: 2, json: { error: { code: "usage", message } } })));
  });

  it("a negative amount where a command takes <sats> is refused as the amount, as a number flag is", async () => {
    // Before: "Unknown option -5 for ghostly wallet receive (ghostly help wallet receive)", an option nobody has.
    const dir = home("sats-positional");
    const cases: [string[], string][] = [
      [["wallet", "receive", "-5"], "<sats> takes a whole number from 1 up, not -5"],
      [["wallet", "receive", "-500"], "<sats> takes a whole number from 1 up, not -500"],
      [["wallet", "receive", "-5", "--network", "testnet"], "<sats> takes a whole number from 1 up, not -5"],
      [["chat", "pay", "bob", "-1"], "<sats> takes a whole number from 1 up, not -1"],
      [["chat", "request", "bob", "-2", "--memo", "x"], "<sats> takes a whole number from 1 up, not -2"],
      [["wallet", "receive", "0"], "<sats> takes a whole number from 1 up, not 0"],
      [["wallet", "receive", "1.5"], "<sats> takes a whole number from 1 up, not 1.5"],
      [["wallet", "receive", "five"], "<sats> takes a whole number from 1 up, not \"five\""],
      // Unchanged: a real unknown option, a number flag's own refusal, and text that starts with a dash.
      [["wallet", "receive", "--nope"], "Unknown option --nope for ghostly wallet receive (ghostly help wallet receive)"],
      [["chat", "pay", "bob", "5", "-x"], "Unknown option -x for ghostly chat pay (ghostly help chat pay)"],
      [["chat", "history", "bob", "--limit", "-5"], "--limit takes a whole number from 1 to 10000, not -5"],
      [["send", "bob", "-5"], "Unknown option -5 for ghostly send (put -- before text that starts with a dash; ghostly help send)"],
    ];
    const seen = [];
    for (const [args] of cases) {
      const result = await ghostly(["--home", dir, ...args], { input: "" });
      seen.push({ args, code: result.code, json: result.json });
    }
    expect(seen).toMatchObject(cases.map(([args, message]) => ({ args, code: 2, json: { error: { code: "usage", message } } })));
  });

  it("pay's --amount and --max-fee and pay-request's --max-fee are usage errors before the profile opens", async () => {
    // Before: the API's words once the profile had opened ("amount must be a number from 1 to 9007199254740991", exit 1),
    // with an invoice only after its mint had quoted it, and --max-fee -1 as "more than the -1 allowed" after a quote.
    const dir = home("pay-flags");
    const cases: [string[], string][] = [
      [["pay", "bob@example.invalid", "--amount", "0"], "--amount takes a whole number of sats from 1 up, not 0"],
      [["pay", "bob@example.invalid", "--amount", "-5"], "--amount takes a whole number of sats from 1 up, not -5"],
      [["pay", "bob@example.invalid", "--amount", "1.5"], "--amount takes a whole number of sats from 1 up, not 1.5"],
      [["pay", "lnbc10n1pjunk", "--max-fee", "-1"], "--max-fee takes a whole number of sats from 0 up, not -1"],
      [["chat", "pay-request", "bob", "pay_1", "--max-fee", "-1"], "--max-fee takes a whole number of sats from 0 up, not -1"],
      [["chat", "pay-request", "bob", "pay_1", "--max-fee", "0.5"], "--max-fee takes a whole number of sats from 0 up, not 0.5"],
    ];
    const seen = [];
    for (const [args] of cases) {
      const result = await ghostly(["--home", dir, ...args], { input: "" });
      seen.push({ args, code: result.code, json: result.json });
    }
    expect(seen).toMatchObject(cases.map(([args, message]) => ({ args, code: 2, json: { error: { code: "usage", message } } })));
  });

  it("--hold's range is the API's", () => {
    expect(HOLD_MINUTES).toBe(HOLD_MAX_MINUTES);
  });
});
