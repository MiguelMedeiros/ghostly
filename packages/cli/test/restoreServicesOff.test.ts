import { join } from "node:path";
import { expect, it } from "vitest";
import { ghostly, home, ok } from "./support/cli";
// covers: headless.backup

const NO_PASS = { GHOSTLY_BACKUP_PASSPHRASE: "" };

// A backup carries the profile's services with their targets and grants. Restored on another machine, the same
// loopback address may be another app: the restored profile serves none of them until the person turns each on there.
it("restores a profile's services turned off, and its answer names them and how to turn each back on", async () => {
  const dir = home("restore-services");
  ok(await ghostly(["--home", dir, "service", "add", "admin", "http://127.0.0.1:4655"]));
  ok(await ghostly(["--home", dir, "service", "add", "wiki", "http://127.0.0.1:4656"]));
  ok(await ghostly(["--home", dir, "service", "enable", "wiki", "--off"]));
  const before = ok(await ghostly(["--home", dir, "service", "list"])).services as { name: string; enabled: boolean }[];
  expect(before.find((s) => s.name === "admin")?.enabled).toBe(true);
  const file = join(dir, "b.bak");
  ok(await ghostly(["--home", dir, "profile", "backup", "--out", file, "--no-passphrase"], { env: NO_PASS }));

  const moved = home("restore-services-moved");
  const restored = ok(await ghostly(["--home", moved, "profile", "restore", file, "moved", "--use"], { env: NO_PASS }));
  // Only the one that was on: the other was off already and stays so.
  expect(restored.servicesOff).toEqual([{ service: expect.any(String), name: "admin", target: "http://127.0.0.1:4655", turnOn: expect.stringMatching(/^ghostly service enable \S+$/) }]);

  const after = ok(await ghostly(["--home", moved, "service", "list"])).services as { id: string; name: string; enabled: boolean; target: string }[];
  expect(after.map((s) => [s.name, s.target, s.enabled]).sort()).toEqual([["admin", "http://127.0.0.1:4655", false], ["wiki", "http://127.0.0.1:4656", false]]);

  // Turned on again here, it stays on: only the first start of a restored profile turns them off.
  const admin = after.find((s) => s.name === "admin")!;
  ok(await ghostly(["--home", moved, "service", "enable", admin.id]));
  const again = ok(await ghostly(["--home", moved, "service", "list"])).services as { name: string; enabled: boolean }[];
  expect(again.find((s) => s.name === "admin")?.enabled).toBe(true);
}, 120_000);
