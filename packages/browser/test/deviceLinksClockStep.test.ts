import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceLinks, TURN_HINT_EVERY_MS, type DeviceLinksOptions } from "../src/devices/links";
import type { DeviceRecord } from "../src/devices/state";
// covers: devices.turn.read, devices.links.session

/*
 * The turn reads a hint from another device and a link closed from the other end start (WISP 06 § When a device
 * checks: "at once on a hint") keep their 30-second pace whatever the device clock does. Their last-read times are of
 * this run: one later than now (the clock went back since, an NTP step or a date set right) counts as long ago. Before,
 * after a step back neither read the turn for as long as the clock went back, and the hint's read was put off as long.
 */

const STEPS: [string, number][] = [["no step", 0], ["back 10 min", -10 * 60_000], ["back 1 h", -60 * 60_000], ["forward 1 h", 60 * 60_000]];

interface Probe { hinted(): Promise<void>; linkLost(): Promise<void> }

function linksOf(state: "standby" | "active") {
  const count = { reads: 0, shows: 0, activeHints: 0, later: [] as number[] };
  const options = {
    profile: "ghostly", transport: {} as never, watchTurn: true, createPeerConnection: undefined,
    readRecord: async () => { count.reads++; return { state } as DeviceRecord; },
    onActiveHint: () => { count.activeHints++; },
  } as unknown as DeviceLinksOptions;
  const links = new DeviceLinks(options);
  // What the read shows, and the deferred read's timer, are not what is measured here: only how many reads start.
  Object.assign(links, { checkAndShow: async () => { count.shows++; }, later: (ms: number) => { count.later.push(ms); } });
  return { probe: links as unknown as Probe, count };
}

let now = 9_000_000_000;
afterEach(() => { vi.restoreAllMocks(); });
const clock = () => { now = 9_000_000_000; vi.spyOn(Date, "now").mockImplementation(() => now); };

describe("a standby's turn reads on a hint and on a link closed from the other end", () => {
  for (const [name, step] of STEPS) {
    it(`a hint and a closed link 31 s after the last ones read the turn, clock ${name}`, async () => {
      clock();
      const { probe, count } = linksOf("standby");
      await probe.hinted();
      await probe.linkLost();
      expect(count).toMatchObject({ reads: 2, shows: 2 });
      now += step + TURN_HINT_EVERY_MS + 1_000;
      await probe.hinted();
      await probe.linkLost();
      expect(count).toMatchObject({ reads: 4, shows: 4, later: [] });
    });

    it(`the pace holds after the read, clock ${name}: a hint and a closed link 5 s later read nothing more`, async () => {
      clock();
      const { probe, count } = linksOf("standby");
      await probe.hinted();
      await probe.linkLost();
      now += step + TURN_HINT_EVERY_MS + 1_000;
      await probe.hinted();
      await probe.linkLost();
      now += 5_000;
      await probe.hinted();
      await probe.linkLost();
      // One read is put off to the end of the 30 s, never longer.
      expect(count).toMatchObject({ reads: 4, shows: 4, later: [TURN_HINT_EVERY_MS - 5_000] });
    });
  }

  it("the clock going back between two hints inside 30 s reads at once rather than in as long as it went back", async () => {
    clock();
    const { probe, count } = linksOf("standby");
    await probe.hinted();
    now += 5_000 - 10 * 60_000;
    await probe.hinted();
    expect(count).toMatchObject({ reads: 2, shows: 2, later: [] });
  });
});

describe("the active device's turn read on a hint", () => {
  for (const [name, step] of STEPS) {
    it(`a hint 31 s after the last one goes to the engine, clock ${name}`, async () => {
      clock();
      const { probe, count } = linksOf("active");
      await probe.hinted();
      now += step + TURN_HINT_EVERY_MS + 1_000;
      await probe.hinted();
      expect(count).toMatchObject({ activeHints: 2, later: [] });
      now += 5_000;
      await probe.hinted();
      expect(count).toMatchObject({ activeHints: 2, later: [TURN_HINT_EVERY_MS - 5_000] });
    });
  }
});
