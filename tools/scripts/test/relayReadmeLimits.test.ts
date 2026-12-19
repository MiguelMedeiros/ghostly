import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import * as pkarr from "../../../infra/services/pkarr-relay/relay.mjs";
import * as hyperdht from "../../../infra/services/hyperdht-relay/relay.mjs";

// covers: transport.pkarr-relay, transport.hyperdht-relay

/**
 * Each relay reads a GHOSTLY_RELAY_<LIMIT> for every entry of its DEFAULT_LIMITS. An operator finds them in the README
 * only: the fragments limit of both was read but listed in neither.
 */
it.each([
  ["pkarr-relay", pkarr],
  ["hyperdht-relay", hyperdht],
] as const)("the %s README lists every limit the relay reads", (name, relay) => {
  const readme = readFileSync(new URL(`../../../infra/services/${name}/README.md`, import.meta.url), "utf8");
  const missing = Object.keys(relay.DEFAULT_LIMITS).map(relay.limitVariable).filter(variable => !readme.includes(`\`${variable}\``));
  expect(missing).toEqual([]);
});
